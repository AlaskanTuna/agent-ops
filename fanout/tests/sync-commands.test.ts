import { expect, test } from 'bun:test'
import { existsSync, renameSync } from 'node:fs'
import { join } from 'node:path'
import { machine, secret, codex, config } from './helpers/setup'
import { decode, encode } from '../src/sync/code'

const doc = '.agents/AGENTS.md'
const skill = '.agents/skills/demo'
const state = '.local/share/agent-ops/sync/'
const setup = state + 'setup.json'
const timer = '.config/systemd/user/agent-ops-sync.timer'

function device(systemd = false) {
  const m = machine()
  m.env.PATH += ':/usr/bin:/bin'
  m.bin('gh', 'exit 1')
  m.bin('systemctl', systemd ? 'echo "$@" >> "$HOME/units"' : 'exit 1')
  function json(...args: string[]) {
    const r = m.run(...args, '--json')
    expect(r.code, r.out).toBe(0)
    return JSON.parse(r.out)
  }
  return { ...m, json }
}

function source() {
  const m = device(true)
  const address = join(m.box, 'shared.git')
  expect(
    Bun.spawnSync(['git', 'init', '--bare', '--initial-branch=main', address], { cwd: m.home, env: m.env }).success
  ).toBeTrue()
  m.file(doc, 'one')
  return { ...m, address, init: () => m.json('sync', 'init', address, '--share').code as string }
}

test('init previews without writes, shares once, and prints a reusable join command', async () => {
  const a = source()
  a.file(skill + '/SKILL.md', secret)
  a.file(skill + '/run.sh', 'echo ok', 0o755)
  a.file('.agents/skills/fanout/SKILL.md', 'installed')
  const before = a.snapshot()
  const plan = a.json('sync', 'init', a.address, '--yes')
  expect(plan.message).toContain('excluded skill')
  expect(plan.message).toContain('can run')
  const cancelled = await a.tty([['Start sharing?', 'n']], 56, 0, [...a.cli, 'sync', 'init', a.address])
  expect(cancelled.out).toContain('Nothing was changed')
  expect(a.snapshot()).toEqual(before)
  const code = a.init()
  expect(decode(code)).toMatchObject({ address: a.address, key: 1, revision: 1 })
  expect(a.run('sync', 'code').out).toContain('fanout join ' + code)
  expect(a.json('sync')).toMatchObject({ role: 'source', paused: false })
  expect(a.read(timer)).toContain('30')
  expect(a.read(timer.replace('.timer', '.service'))).toContain('fanout sync --auto')
  expect(a.read('units')).toContain('enable --now agent-ops-sync.timer')
  expect(a.run('sync', 'take', doc).out).toContain('receiver')
})

test('public GitHub repositories and invalid codes are refused without writing', () => {
  const m = device()
  m.bin('gh', 'echo false')
  const before = m.snapshot()
  const r = m.run('sync', 'init', 'https://github.com/team/public.git', '--json')
  expect(r.code).toBe(2)
  expect(JSON.parse(r.out).error).toContain('private')
  expect(m.run('join', 'bad', '--json').out).toContain('fanout sync code')
  expect(m.snapshot()).toEqual(before)
})

test('join shows all differences before writing, cancel also leaves the timer alone', async () => {
  const a = source()
  a.file('.agents/docs/b.md', 'other')
  const code = a.init()
  const b = device(true)
  b.file(doc, secret)
  b.file('.agents/docs/b.md', 'b')
  b.file(timer, 'existing')
  const before = b.snapshot()
  const plan = b.json('join', code)
  expect(plan.differences.sort()).toEqual([doc, '.agents/docs/b.md'].sort())
  const r = await b.tty([['How should we handle', '\x03']], 56, 0, [...b.cli, 'join', code])
  expect(r.out).toContain(doc)
  expect(r.out).toContain('.agents/docs/b.md')
  expect(r.out).toContain('Nothing was changed')
  expect(b.snapshot()).toEqual(before)
  b.json('join', code, '--yes')
  expect(b.read(doc)).toBe(secret)
  b.json('sync', 'take', doc)
  expect(b.read(doc)).toBe('one')
  expect(b.run('sync', 'undo').out).toContain('source')
})

test('two machines handle edits, conflicts, new scripts, pause, undo and leave', () => {
  const a = source()
  a.file('.config/agent-ops/catalog.csv', 'harness,model,tier\nfake,f1,2\n')
  a.file(skill + '/SKILL.md', 'plain')
  const b = device(true)
  b.json('join', a.init(), '--yes')
  expect(b.read(doc)).toBe('one')
  b.file(doc, secret)
  a.file(doc, 'two')
  a.file(skill + '/run.sh', 'echo ok')
  a.json('sync', 'now')
  b.json('sync', 'pause')
  expect(b.run('sync', '--auto')).toEqual({ code: 0, out: '' })
  expect(existsSync(b.path(skill + '/run.sh'))).toBeFalse()
  b.json('sync', 'resume')
  expect(b.run('sync', '--auto')).toEqual({ code: 0, out: '' })
  const brief = b.run('status', '--brief').out
  expect(brief).toMatch(/SYNC .*AGENTS.md/)
  expect(brief).toMatch(/SYNC .*script/)
  expect(b.read(doc)).toBe(secret)
  b.json('sync', 'keep', doc)
  expect(b.run('status', '--brief').out).not.toContain(doc)
  b.json('sync', 'take', doc)
  expect(b.read(doc)).toBe('two')
  a.json('sync', 'undo', '--drop-edits')
  b.json('sync', 'now')
  expect(b.read(doc)).toBe('one')
  const seen = b.read(state + 'seen.json')
  expect(JSON.stringify(JSON.parse(seen))).toContain('"revision":3')
  expect(b.json('sync', 'leave').message).toContain('shared model list is off')
  expect(b.read(state + 'seen.json')).toBe(seen)
  expect(b.read(doc)).toBe('one')
  expect(existsSync(b.path(setup))).toBeFalse()
  expect(existsSync(b.path('.config/agent-ops/catalog.shared.csv'))).toBeFalse()
  expect(
    b.snapshot().some(([name]) => String(name).includes('backups/') && String(name).endsWith('catalog.shared.csv'))
  ).toBeTrue()
  expect(b.read('units')).toContain('disable --now agent-ops-sync.timer')
}, 15000)

test('auto recovers before fetching, waits two days to report a failed fetch and clears it on success', () => {
  const a = source(),
    b = device()
  b.json('join', a.init(), '--yes')
  const journal = state + 'journal.json'
  b.file(journal, JSON.stringify({ active: JSON.parse(b.read(state + 'active.json')), steps: [] }))
  renameSync(a.address, a.address + '.offline')
  b.env.FANOUT_NOW = '2027-01-01T00:00:00Z'
  expect(b.run('sync', '--auto')).toEqual({ code: 0, out: '' })
  expect(existsSync(b.path(journal))).toBeFalse()
  b.env.FANOUT_NOW = '2027-01-02T23:59:00Z'
  expect(b.run('sync', '--auto')).toEqual({ code: 0, out: '' })
  expect(b.run('status', '--brief').out).not.toContain('SYNC')
  b.env.FANOUT_NOW = '2027-01-03T00:00:00Z'
  expect(b.run('status', '--brief').out).toMatch(/SYNC .*fetch/)
  renameSync(a.address + '.offline', a.address)
  b.json('sync', 'now')
  expect(b.run('status', '--brief').out).not.toContain('SYNC')
})

test('source holds stay private and can be accepted, a joined machine can replace a lost source', () => {
  const a = source(),
    b = device()
  const code = a.init()
  b.json('join', code, '--yes')
  const token = 'gh' + 'p_' + 'q7Rz2LmX9vKpT4wY'.repeat(2)
  a.file(skill + '/SKILL.md', token)
  a.file('.agents/docs/private.md', token)
  expect(a.run('sync', 'now').out).toContain('possible secret')
  const brief = a.run('status', '--brief').out
  expect(brief).toMatch(/SYNC .*held/)
  expect(brief).not.toContain('ghp_')
  a.json('sync', 'ok', skill)
  b.json('sync', 'now')
  const next = b.json('sync', 'init', '--new-key', '--share').code
  expect(decode(next)).toMatchObject({ key: 2, setup: decode(code).setup })
  expect(JSON.parse(b.read(setup)).previous.key).toBe(1)
})

test('without systemd, only a top-level command starts a detached sync once an hour', async () => {
  const a = source(),
    b = device()
  b.env.FANOUT_NOW = '2027-01-01T00:00:00Z'
  b.json('join', a.init(), '--yes')
  expect(existsSync(b.path(timer))).toBeFalse()
  a.file(doc, 'two')
  a.json('sync', 'now')
  b.env.FANOUT_NOW = '2027-01-01T01:00:00Z'
  b.env.FANOUT_DEPTH = '1'
  b.run('--version')
  await Bun.sleep(250)
  expect(b.read(doc)).toBe('one')
  delete b.env.FANOUT_DEPTH
  b.run('--version')
  // The file is missing for a moment while it is switched.
  for (let i = 0; i < 50 && (!existsSync(b.path(doc)) || b.read(doc) === 'one'); i++) await Bun.sleep(50)
  expect(b.read(doc)).toBe('two')
  a.file(doc, 'three')
  a.json('sync', 'now')
  b.run('--version')
  await Bun.sleep(250)
  expect(b.read(doc)).toBe('two')
}, 10000)

test('setup offers sharing last, defaults to no and includes it in the menu', async () => {
  const b = device()
  b.bin('codex', codex)
  const first = await b.tty([
    ['Set up this machine?', 'y'],
    ['Run a small test job?', 'n'],
    ['Share this setup', '\r']
  ])
  expect(first.code).toBe(0)
  expect(existsSync(b.path(setup))).toBeFalse()
  const again = await b.tty([['What do you want to change?', '\x1b[A\r']])
  expect(again.out).toContain('Share this setup')
}, 10000)

test('one answer per difference and a single join confirmation before setting up an account', async () => {
  const a = source(),
    b = device()
  a.file('.agents/docs/b.md', 'second')
  b.file(doc, secret)
  b.file('.agents/docs/b.md', 'mine')
  b.bin('codex', codex)
  const cmd = [...b.cli, 'join', a.init()]
  const each: [string, string][] = [
    ['How should we handle', '\x1b[A\r'],
    [doc, '\r'],
    ['.agents/docs/b.md', '\x1b[B\r']
  ]
  const before = b.snapshot()
  const cancelled = await b.tty([...each, ['Join this setup?', 'n']], 80, 0, cmd)
  expect(cancelled.out).toContain('Nothing was changed')
  expect(b.snapshot()).toEqual(before)
  const joined = await b.tty([...each, ['Join this setup?', 'y'], ['Run a small test job?', 'n']], 80, 0, cmd)
  expect(joined.code, joined.out).toBe(0)
  expect(b.read(doc)).toBe(secret)
  expect(b.read('.agents/docs/b.md')).toBe('second')
  expect(b.read(config)).toContain('codex')
}, 12000)

if (!existsSync(join(import.meta.dir, '../src/sync/fetch.ts')))
  test('cancel after GitHub grants access warns about the read-only key', async () => {
    const a = source(),
      b = device(true)
    const code = encode({ ...decode(a.init()), address: 'git@github.com:org/setup.git' })
    b.env.TEST_REMOTE = a.address
    b.bin('gh', 'case "$*" in *read_only=true*) exit 0;; *) exit 1;; esac')
    const before = b.snapshot()
    const r = await b.tty([['Join this setup?', '\x03']], 80, 0, [...b.cli, 'join', code])
    expect(r.out).toContain('deploy key remains on GitHub')
    expect(b.snapshot()).toEqual(before)
  })

test('a public key can be allowed only for reading, with no key in the output', () => {
  const a = source()
  const code = decode(a.init())
  a.file(setup, JSON.stringify({ ...JSON.parse(a.read(setup)), address: 'git@github.com:team/shared.git' }))
  a.bin('gh', 'case "$*" in *repos/team/shared/keys*read_only=true*) exit 0;; *) exit 1;; esac')
  expect(a.json('sync', 'allow', code.publicKey).message).toContain('Read access')
  expect(a.run('sync', 'allow', 'bad').out).toContain('sync allow')
})

test('an unknown host never prints a temporary key that cannot be used again', () => {
  const b = device()
  const r = b.run('sync', 'init', 'git@host:team/shared.git', '--share', '--json')
  expect(r.code).toBe(2)
  expect(r.out).toContain('terminal')
  expect(r.out).not.toContain('ssh-ed25519')
})

test('automatic checks report a damaged journal immediately without printing its contents', () => {
  const a = source(),
    b = device()
  b.json('join', a.init(), '--yes')
  b.file(state + 'journal.json', secret)
  expect(b.run('sync', '--auto')).toEqual({ code: 0, out: '' })
  expect(b.run('status', '--brief').out).toMatch(/SYNC .*journal/)
})

test('source status keeps the reason an item was left out, and leave keeps the private model list', () => {
  const a = source()
  a.file('.agents/skills/incomplete/readme', 'only')
  a.file('.config/agent-ops/catalog.csv', 'harness,model,tier\nfake,f1,2\n')
  a.init()
  expect(a.json('sync').message).toContain('missing SKILL.md')
  a.json('sync', 'leave')
  expect(a.read('.config/agent-ops/catalog.csv')).toContain('fake,f1,2')
  expect(a.read(doc)).toBe('one')
})

test('joining names files waiting for a missing agent and marks skills that can run commands', () => {
  const a = source(),
    b = device()
  a.file('.codex/AGENTS.md', 'rules')
  a.file(skill + '/SKILL.md', 'use the script')
  a.file(skill + '/run', 'echo test', 0o755)
  const plan = b.json('join', a.init())
  expect(plan.message).toContain('Install Codex')
  expect(plan.message).toContain('can run commands')
})

test('undo refuses edits unless drop-edits is explicit', () => {
  const a = source()
  a.init()
  a.file(doc, 'two')
  a.json('sync', 'now')
  a.file(doc, 'three')
  expect(a.run('sync', 'undo').code).toBe(2)
  a.json('sync', 'undo', '--drop-edits')
  expect(a.read(doc)).toBe('one')
  expect(
    a
      .snapshot()
      .some(
        ([name]) => String(name).includes('backups/') && String(name).endsWith(doc) && a.read(String(name)) === 'three'
      )
  ).toBeTrue()
})

test('signed-in GitHub preview offers a private repository before creating it', async () => {
  const m = device()
  m.bin(
    'gh',
    `case "$1" in
    auth) exit 0;;
    api) echo alice;;
    *) echo "$*" >> "$HOME/changes";;
  esac`
  )
  const before = m.snapshot()
  const r = await m.tty(
    [
      ['Where do you want to share?', '\r'],
      ['Start sharing?', 'n']
    ],
    80,
    0,
    [...m.cli, 'sync', 'init']
  )
  expect(r.out).toContain('private GitHub repository')
  expect(r.out).toContain('alice/agent-ops-setup')
  expect(m.snapshot()).toEqual(before)
})

test('manual fetch failures also start the two day clock', () => {
  const a = source(),
    b = device(true)
  b.json('join', a.init(), '--yes')
  renameSync(a.address, a.address + '.offline')
  b.env.FANOUT_NOW = '2027-01-01T00:00:00Z'
  expect(b.run('sync', 'now').code).toBe(2)
  expect(b.run('status', '--brief').out).not.toContain('SYNC')
  b.env.FANOUT_NOW = '2027-01-03T00:00:00Z'
  expect(b.run('status', '--brief').out).toMatch(/SYNC .*fetch/)
})

test('a key in place lets a script join, and a first join does not report every skill as changed', () => {
  const a = source()
  a.file(skill + '/SKILL.md', 'one')
  a.file(skill + '/run.sh', 'echo ok', 0o755)
  const code = a.init()
  const b = device(true)
  b.file('.config/agent-ops/sync/git', 'mine')
  b.file('.config/agent-ops/sync/git.pub', 'mine')
  expect(b.json('join', code, '--yes').updated).toBe(2)
  expect(b.read('.config/agent-ops/sync/git')).toBe('mine')
  expect(b.run('status', '--brief').out).not.toContain('SYNC')
  a.file(skill + '/scripts/new.sh', 'echo new', 0o755)
  a.json('sync', 'now')
  b.json('sync', 'now')
  expect(b.run('status', '--brief').out).toContain('gained')
  expect(b.run('sync').out).toContain('gained')
  expect(b.run('status', '--brief').out).not.toContain('gained')
})

test('promotion keeps the verified model list with or without a private catalog', () => {
  for (const partial of [false, true]) {
    const a = source(),
      b = device(),
      c = device()
    const file = '.config/agent-ops/catalog.csv'
    const shared = '.config/agent-ops/catalog.shared.csv'
    a.file(file, 'harness,model,tier\nx,y,2\nx,z,3\n')
    if (partial) b.file(file, 'harness,model,tier\nx,y,1\n')
    b.json('join', a.init(), '--yes')
    const next = b.json('sync', 'init', '--new-key', '--share')
    c.json('join', next.code, '--yes')
    expect(c.read(shared)).toBe(b.read(shared))
    expect(next.message).toContain(shared)
  }
})

test('a removal hold names every item alongside a login file and now reports what it removed', () => {
  const a = source()
  const removed = ['a', 'b', 'c', 'd'].map((name) => '.claude/' + name + '.md')
  for (const id of removed) a.file(id, 'shared')
  a.init()
  renameSync(a.path('.claude'), a.path('aside'))
  a.file(skill + '/SKILL.md', 'private')
  a.file(skill + '/.env', 'local')
  a.run('sync', '--auto')
  const warning = '4 removed: ' + removed.join(', ') + '. Run fanout sync now to remove them everywhere'
  expect(a.run('status', '--brief').out).toContain(warning)
  const status = a.json('sync')
  expect(status.message).toContain(warning)
  expect(status.removed).toEqual(removed)
  expect(status.held).toContain(warning)
  expect(JSON.parse(a.read(state + 'alerts.json')).held).toContain(warning)
  expect(a.run('sync').out).toContain('login file')
  const result = a.json('sync', 'now')
  expect(result.removed).toEqual(removed)
  expect(result.message).toContain('4 removed: ' + removed.join(', '))
  expect(result.message).not.toContain('to remove them')
})

test('undo requires consent to move a clone and reports its backup', () => {
  const a = source()
  a.file(skill + '/SKILL.md', 'first')
  a.init()
  a.file(skill + '/SKILL.md', 'second')
  a.file(skill + '/.git/config', 'private')
  a.json('sync', 'now')
  expect(a.run('sync', 'undo').out).toContain('--drop-edits')
  const result = a.json('sync', 'undo', '--drop-edits')
  expect(result.message).toContain(result.backup)
  expect(existsSync(join(result.backup, skill, '.git/config'))).toBeTrue()
  expect(a.read(skill + '/SKILL.md')).toBe('first')
})

test('undo of the first shared model list clears only shared columns', () => {
  const a = source()
  a.init()
  const file = '.config/agent-ops/catalog.csv'
  const header = 'harness,model,tier,billing,note,aliases\n'
  a.file(file, header + 'x,y,1,free,shared,"a,b"\nx,z,,paid,,local\n')
  a.json('sync', 'now')
  a.json('sync', 'undo')
  expect(a.read(file)).toBe(header + 'x,y,,free,,"a,b"\nx,z,,paid,,local\n')
  expect(a.json('sync', 'now').state).toBe('current')
  a.json('sync', 'undo')
  expect(a.read(file)).toContain('x,y,1,free,shared,"a,b"')
})

test('the timer includes the gitleaks directory found at init', () => {
  const a = source()
  a.bin('gitleaks', 'exit 0')
  a.init()
  expect(a.read(timer.replace('.timer', '.service'))).toContain(a.path('bin'))
})

test('a gitleaks hold survives a missing scanner until the same bytes are approved', () => {
  const a = source()
  a.init()
  a.bin('gitleaks', `echo '[{"File":"${doc}"}]'; exit 42`)
  a.file(doc, 'scanner only')
  expect(a.json('sync', 'now').state).toBe('held')
  renameSync(a.path('bin/gitleaks'), a.path('disabled'))
  a.env.FANOUT_NOW = new Date(Date.now() + 3600000).toISOString()
  a.run('sync', '--auto')
  expect(decode(a.json('sync', 'code').code).revision).toBe(1)
  expect(a.json('sync').message).toContain('possible secret')
  expect(a.json('sync', 'ok', doc).revision).toBe(2)
  a.file(doc, 'changed')
  expect(a.json('sync', 'now').revision).toBe(3)
})

test('leave refuses to forget an interrupted source undo', () => {
  const a = source()
  a.init()
  const path = state + 'source.json'
  a.file(path, JSON.stringify({ ...JSON.parse(a.read(path)), undo: { backup: '1-abc', steps: [] } }))
  expect(a.run('sync', 'leave').out).toContain('fanout sync now')
  expect(JSON.parse(a.read(path)).undo.backup).toBe('1-abc')
  expect(a.json('sync').role).toBe('source')
})

test('init after source leave explains how to reuse a setup or start fresh', () => {
  const a = source()
  a.init()
  a.json('sync', 'leave')
  const result = a.run('sync', 'init', a.address, '--share')
  expect(result.code).toBe(2)
  expect(result.out).toContain('fanout sync init --new-key')
  expect(result.out).toContain('new private repository')
  expect(a.json('sync').role).toBeNull()
})

test('GitHub preview warns when gh cannot verify repository privacy', () => {
  const m = device()
  const preview = m.json('sync', 'init', 'https://github.com/team/setup')
  expect(preview.message).toMatch(/could not verify.*private/i)
  m.bin('gh', 'echo true')
  expect(m.json('sync', 'init', 'https://github.com/team/setup').message).not.toContain('verify')
})

test('promotion never introduces a receiver-only private model list', () => {
  const a = source(),
    b = device(),
    c = device()
  b.file('.config/agent-ops/catalog.csv', 'harness,model,tier\nx,y,2\n')
  b.json('join', a.init(), '--yes')
  const next = b.json('sync', 'init', '--new-key', '--share')
  c.json('join', next.code, '--yes')
  expect(existsSync(c.path('.config/agent-ops/catalog.shared.csv'))).toBeFalse()
})
