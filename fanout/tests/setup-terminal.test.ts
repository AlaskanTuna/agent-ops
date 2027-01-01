import { test, expect } from 'bun:test'
import { readdirSync, existsSync, statSync } from 'node:fs'
import { machine, codex, claude, config, settings, token, data, secret } from './helpers/setup'

const enter = '\r',
  down = '\x1b[B',
  stop = '\x03'
const confirm = 'Set up this machine?',
  job = 'Run a small test job?',
  menu = 'What do you want to change?'
const choices: [string, string][] = [
  ['Which accounts', down + ' ' + enter],
  ['Paste the token', token + enter],
  ['Which agents', enter],
  [confirm, enter],
  [job, enter]
]
function pair() {
  const m = machine()
  m.bin('codex', codex)
  m.bin('claude', claude)
  m.file(settings, JSON.stringify({ env: { OLD: secret } }))
  return m
}
test('80 columns, one safe account, accept everything, then exit the menu', async () => {
  const m = machine()
  m.bin('codex', codex)
  const r = await m.tty([
    [confirm, enter],
    [job, enter]
  ])
  if (process.env.SETUP_SCREEN) console.log(JSON.stringify(r.raw))
  expect(r.code, r.out).toBe(0)
  expect(r.out).toContain('Your first job worked')
  expect(r.out).toContain('included in your plan')
  expect(r.out).not.toContain('Which accounts')
  expect(readdirSync(m.box)).toEqual(['home'])
  const before = m.snapshot()
  const again = await m.tty([[menu, '\x1b[A' + enter]], 56)
  expect(again.code, again.out).toBe(0)
  expect(again.out).not.toContain('██')
  expect(m.snapshot()).toEqual(before)
})

for (let i = 0; i < choices.length; i++)
  test('cancel at ' + choices[i][0], async () => {
    const m = pair()
    const before = m.snapshot()
    const r = await m.tty([...choices.slice(0, i), [choices[i][0], stop]], 56)
    expect(r.code, r.out).toBe(1)
    expect(r.out).not.toContain('██')
    if (i < 4) {
      expect(r.out).toContain('Nothing was changed')
      expect(m.snapshot()).toEqual(before)
    } else expect(m.read(config)).toContain('claude')
  })

test('free trial success proves the model for normal jobs', async () => {
  const m = machine()
  m.bin('opencode', '[ "$1" = run ] && echo done >summary.txt')
  m.file('.local/share/opencode/auth.json', '{"opencode":{"type":"api","key":"fixture"}}')
  const r = await m.tty([
    [confirm, enter],
    [job, enter]
  ])
  expect(r.out).toContain('Your first job worked')
  expect(m.read(data + 'learned/state.jsonl')).toContain('"result":"pass"')
})

test('one failed attempt still finishes setup', async () => {
  const m = machine()
  m.bin('codex', codex.replace('echo done > summary.txt', 'echo tried >>"$HOME/calls"; exit 1'))
  const r = await m.tty([
    [confirm, enter],
    [job, enter]
  ])
  expect(r.code, r.out).toBe(0)
  expect(r.out).toContain('fanout doctor')
  expect(m.read('calls')).toBe('tried\n')
})

if (!process.env.SETUP_BINARY)
  for (let i = 1; i <= 8; i++)
    test('SIGKILL after setup write ' + i, async () => {
      const m = pair()
      const r = await m.tty(choices.slice(0, 4), 80, i)
      expect(r.signal, r.out).toBe('SIGKILL')
      const pending = data + 'setup-pending.json'
      expect(m.read(pending)).not.toContain(token)
      expect(m.read(pending)).not.toContain(secret)
      const retry = await m.tty(
        i === 1
          ? [
              ['Start over', enter],
              ['Paste the token', token + 'new' + enter],
              [job, 'n']
            ]
          : [[job, 'n']]
      )
      expect(retry.code, retry.out).toBe(0)
      expect(existsSync(m.path(pending))).toBe(false)
      const keys = '.config/agent-ops/secrets.env'
      expect(statSync(m.path(keys)).mode & 0o777).toBe(0o600)
      expect(m.read(keys)).toContain(i === 1 ? token + 'new' : token)
      expect(readdirSync(m.path(data + 'backups'))).toHaveLength(1)
      for (const hook of ['stop', 'session']) expect(m.read(settings).split('fanout-' + hook + '-hook')).toHaveLength(2)
      const before = m.snapshot()
      expect(m.run('setup', '--yes', '--json').code).toBe(0)
      expect(m.snapshot()).toEqual(before)
    })

test('paid key is hidden, explicit spending consent defaults to no', async () => {
  const m = machine()
  m.bin('codex', codex)
  expect(m.run('setup', '--yes').code).toBe(0)
  const before = m.snapshot()
  const pay = (answer: string) =>
    m.tty([
      [menu, down + enter],
      ['Which pay-as-you-go', enter],
      ['Paste the API key', token + enter],
      ['Allow Meta', answer]
    ])
  expect((await pay(enter)).code).toBe(0)
  expect(m.snapshot()).toEqual(before)
  const paid = await pay('y')
  expect(paid.code, paid.out).toBe(0)
  expect(m.read(config)).toContain('paid = true')
  expect(m.read(config)).not.toContain(token)
  expect(m.read('.config/agent-ops/secrets.env')).toContain('META_MODEL_API_KEY=' + token)
  expect(m.run('setup', '--json').code).toBe(0)
})

test('Codex API keys only get pricing advice and no offer to spend', async () => {
  const m = machine()
  m.bin('codex', codex)
  m.file('.codex/auth.json', JSON.stringify({ auth_mode: 'apikey', OPENAI_API_KEY: token }))
  const before = m.snapshot()
  expect(m.run('setup', '--yes').code).toBe(2)
  const r = await m.tty([])
  expect(r.out).toContain('~/.config/agent-ops/catalog.csv')
  expect(r.out).not.toContain('Which accounts')
  expect(r.out).not.toContain('not signed in')
  expect(r.code).toBe(2)
  expect(m.snapshot()).toEqual(before)
})

test('menu adds and removes accounts with their history intact', async () => {
  const m = machine()
  m.bin('codex', codex)
  expect(m.run('setup', '--yes').code).toBe(0)
  m.file('.codex-work/auth.json', '{"tokens":{"account_id":"work"}}')
  const add = await m.tty([
    [menu, enter],
    ['Add or remove an account?', enter],
    ['Which accounts', enter],
    ['Add codex-work?', enter]
  ])
  expect(add.code, add.out).toBe(0)
  expect(m.read(config)).toContain('codex-work')
  const remove = await m.tty([
    [menu, enter],
    ['Add or remove an account?', down + enter],
    ['Remove codex?', 'y']
  ])
  expect(remove.code, remove.out).toBe(0)
  expect(JSON.parse(m.read(data + 'accounts.json')).codex.retired).toBe(true)
})

test('a change between preview and apply stops before writing any account', async () => {
  const m = pair()
  const r = await m.tty([
    ['Which accounts', enter],
    ['Which agents', enter],
    [
      confirm,
      () => {
        m.file(settings, '{}')
        return enter
      }
    ]
  ])
  expect(r.code, r.out).toBe(2)
  expect(r.out).toContain('changed')
  expect(m.read(settings)).toBe('{}')
  expect(existsSync(m.path(config))).toBe(false)
  expect(existsSync(m.path(data + 'setup-pending.json'))).toBe(false)
})

test('skip broken hooks by hand and finish a narrow screen', async () => {
  const m = pair()
  m.file(settings, '{"hooks":false}')
  const r = await m.tty(
    [
      ['Which accounts', enter],
      ['Which agents', enter],
      [confirm, enter],
      [job, 'n']
    ],
    56
  )
  expect(r.out).toContain('by hand')
  expect(m.read(settings)).toBe('{"hooks":false}')
  expect(r.code, r.out).toBe(0)
  expect(r.out.split(/\r?\n/).filter((l) => Bun.stringWidth(l) > 56)).toEqual([])
})

test('Claude job redacts its token in the ledger and worker logs', async () => {
  const m = machine()
  m.bin(
    'claude',
    `if [ "$1" = -p ]; then
echo "$CLAUDE_CODE_OAUTH_TOKEN" >&2
echo '{"type":"result","subtype":"success","result":"done"}'
echo done >summary.txt
exit 0
fi
` + claude
  )
  m.file(settings, JSON.stringify({ env: { OLD: secret } }))
  const r = await m.tty([['Which accounts', ' ' + enter], ...choices.slice(1)])
  expect(r.out).toContain('Your first job worked')
  for (const f of readdirSync(m.path(data), { recursive: true, encoding: 'utf8' })) {
    if (f.startsWith('backups/') || !statSync(m.path(data + f)).isFile()) continue
    expect(m.read(data + f)).not.toContain(token)
    expect(m.read(data + f)).not.toContain(secret)
  }
})

test('a second Codex login lists its own models after consent and appears next', async () => {
  const m = machine()
  m.bin(
    'codex',
    codex.replace(
      'case "$1" in',
      `case "$1" in
    debug) [ "$CODEX_HOME" = "$HOME/.codex-2" ] && echo '{"models":[{"slug":"gpt-6-luna"}]}' ;;`
    )
  )
  m.file('.codex-2/auth.json', '{"tokens":{"account_id":"other"}}')
  const r = await m.tty([
    ['Which accounts', enter],
    [confirm, enter],
    [job, enter]
  ])
  expect(r.out).toContain('Next up  Codex (second account)')
})

test('extra Claude logins are distinct, worker folders stay out and Antigravity gets no sign-in claim', async () => {
  const m = pair()
  m.bin(
    'claude',
    `case "$CLAUDE_CONFIG_DIR" in
    *.claude-work) echo '{"loggedIn":true,"email":"work@example.invalid"}' ;;
    *.claude-main-fanout|*.claude-fanout) echo '{"loggedIn":true,"email":"worker@example.invalid"}' ;;
    *) echo '{"loggedIn":true,"email":"main@example.invalid"}' ;;
esac`
  )
  for (const folder of ['.claude-work', '.claude-copy', '.claude-main-fanout', '.claude-fanout'])
    m.file(folder + '/.credentials.json', '{}')
  m.bin('agy', 'exit 1')
  const before = m.snapshot()
  const r = await m.tty([['Which accounts', stop]])
  expect(r.out).toContain('Claude Code (work)')
  expect(r.out).not.toContain('Claude Code (copy)')
  expect(r.out).not.toContain('fanout)')
  expect(r.out).toContain('Antigravity is installed')
  expect(m.snapshot()).toEqual(before)
})

test('a removed codex2 returns with its recorded name', async () => {
  const m = machine()
  m.bin('codex', codex)
  m.file('.codex-2/auth.json', '{"tokens":{"account_id":"two"}}')
  expect(m.run('account', 'adopt').code).toBe(0)
  expect(m.run('account', 'remove', 'codex2').code).toBe(0)
  const r = await m.tty([
    [menu, enter],
    ['Add or remove', enter],
    ['Which accounts', enter],
    ['Add codex2?', enter]
  ])
  expect(r.code, r.out).toBe(0)
  expect(m.read(config)).toContain('[accounts.codex2]')
})

test('installer clears staging before starting setup and keeps the hourly timer', async () => {
  const m = machine(false)
  m.env.PATH += ':/usr/bin:/bin'
  const dir = 'agent-ops-1.0.0-linux-' + process.arch
  m.file(dir + '/BUILD', 'version=1.0.0')
  m.file(dir + '/skill/SKILL.md', 'fixture')
  m.file(dir + '/update.sh', '')
  m.file(
    dir + '/fanout',
    `#!/bin/sh
if [ "$1" = setup ]; then
  echo started
  for d in "$HOME"/.local/lib/agent-ops/app/stage.*; do [ ! -d "$d" ] || exit 3; done
fi`,
    0o700
  )
  expect(Bun.spawnSync(['tar', '-czf', 'archive', dir], { cwd: m.home }).exitCode).toBe(0)
  const sha = new Bun.CryptoHasher('sha256').update(await Bun.file(m.path('archive')).arrayBuffer()).digest('hex')
  m.file(
    'release.json',
    JSON.stringify({
      product: 'agent-ops',
      schema: 1,
      version: '1.0.0',
      files: { ['linux-' + process.arch]: { name: 'archive', size: 1, sha256: sha } }
    })
  )
  m.file('release.json.sig', '')
  m.bin('curl', 'while [ "$1" != -o ]; do shift; done; cp "$HOME/${3##*/}" "$2"')
  m.bin('ssh-keygen', 'exit 0')
  m.bin('systemctl', 'exit 0')
  const r = await m.tty([['Start setup now?', enter]], 80, 0, ['/bin/sh', import.meta.dir + '/../../install.sh'])
  expect(r.out).toContain('started')
  expect(r.code, r.out).toBe(0)
  expect(m.read('.config/systemd/user/agent-ops-update.timer')).toContain('OnCalendar=hourly')
})

for (const [key, choice, label] of [
  ['META_MODEL_API_KEY', '', 'Meta'],
  ['ANTHROPIC_API_KEY', down, 'Anthropic']
])
  test(key + ' wins before spending consent', async () => {
    const m = machine()
    m.bin('codex', codex)
    expect(m.run('setup', '--yes').code).toBe(0)
    m.env[key] = secret
    const before = m.snapshot()
    const r = await m.tty([
      [menu, down + enter],
      ['Which pay-as-you-go', choice + enter],
      ['Paste the API key', token + enter],
      ['Allow ' + label, enter]
    ])
    expect(r.out.slice(0, r.out.indexOf('Allow ' + label))).toContain(key + ' wins over the saved key')
    expect(m.snapshot()).toEqual(before)
  })

test('Claude token environment wins before approval', async () => {
  const m = pair()
  m.env.CLAUDE_OAUTH_TOKEN = secret
  const before = m.snapshot()
  const r = await m.tty([...choices.slice(0, 3), [confirm, stop]])
  expect(r.out.slice(0, r.out.indexOf(confirm))).toContain('CLAUDE_OAUTH_TOKEN wins over the saved token')
  expect(m.snapshot()).toEqual(before)
})

test('a short Claude token may be cut at a line break, a wrapped paste is joined privately', async () => {
  const m = pair()
  const wrapped = token.slice(0, 30) + ' \n' + token.slice(30, 55) + ' ' + token.slice(55)
  const r = await m.tty([
    choices[0],
    // What one line of a 100-column terminal holds.
    ['Paste the token', token.slice(0, 100) + enter],
    ['cut at a line break', wrapped + enter],
    ...choices.slice(2, 4),
    [job, 'n']
  ])
  expect(r.code, r.out).toBe(0)
  expect(r.raw).not.toContain(token.slice(0, 20))
  expect(m.read('.config/agent-ops/secrets.env')).toContain('CLAUDE_OAUTH_TOKEN=' + token + '\n')
})

test('Ctrl+C during the sample job stops its worker and removes the sample', async () => {
  const m = machine()
  m.bin('codex', codex.replace('echo done > summary.txt', 'echo $$ > "$HOME/worker"; exec /bin/sleep 15'))
  const worker = () => Number(m.read('worker'))
  try {
    const r = await m.tty([
      [confirm, enter],
      [job, enter],
      [
        'reading a sample',
        () => {
          const until = Date.now() + 2000
          while (!existsSync(m.path('worker')) && Date.now() < until) Bun.sleepSync(10)
          return stop
        }
      ]
    ])
    expect(existsSync(m.path('worker')), r.out).toBe(true)
    expect(() => process.kill(worker(), 0)).toThrow()
    expect(readdirSync(m.box)).toEqual(['home'])
    expect(r.code).toBe(1)
    expect(r.out).toContain('Stopped')
    expect(r.out).not.toContain('doctor')
    expect(m.read(config)).toContain('codex')
  } finally {
    if (existsSync(m.path('worker'))) {
      try {
        process.kill(worker(), 'SIGKILL')
      } catch {}
    }
  }
})

if (!process.env.SETUP_BINARY) {
  const pending = data + 'setup-pending.json'
  test('restart names the changed file and keeps completed writes', async () => {
    const m = pair()
    expect((await m.tty(choices.slice(0, 4), 80, 4)).signal).toBe('SIGKILL')
    const keys = '.config/agent-ops/secrets.env'
    const saved = statSync(m.path(keys)).ino
    m.file(settings, '{"edited":true}')
    const before = m.snapshot()
    const r = m.run('setup', '--yes', '--json')
    expect(r.code).toBe(2)
    expect(r.out).toContain(settings)
    expect(r.out).toContain('fanout setup --yes --restart')
    expect(m.snapshot()).toEqual(before)
    const fresh = m.run('setup', '--yes', '--restart', '--json')
    expect(fresh.code, fresh.out).toBe(0)
    expect(JSON.parse(fresh.out).files).toContainEqual({ path: '~/.agents/skills/fanout', action: 'Keep' })
    expect(statSync(m.path(keys)).ino).toBe(saved)
    expect(m.read(keys)).toContain(token)
    expect(JSON.parse(m.read(settings)).edited).toBe(true)
    expect(existsSync(m.path(pending))).toBe(false)
  })
  test('terminal Start over replans after an edit and leaves files alone on cancel', async () => {
    const m = pair()
    expect((await m.tty(choices.slice(0, 4), 80, 2)).signal).toBe('SIGKILL')
    m.file(settings, '{"edited":true}')
    const r = await m.tty([
      ['Start over', 'y'],
      ['Which accounts', stop]
    ])
    expect(r.out).toContain(settings)
    expect(r.code).toBe(1)
    expect(existsSync(m.path(pending))).toBe(false)
    expect(m.read(settings)).toBe('{"edited":true}')
    expect(m.read('.config/agent-ops/secrets.env')).toContain(token)
    expect(m.run('pick').out).toContain('fanout setup')
  })
  test('lost token offers Start over without saving a token', async () => {
    const m = pair()
    expect((await m.tty(choices.slice(0, 4), 80, 1)).signal).toBe('SIGKILL')
    const r = m.run('setup', '--yes')
    expect(r.code).toBe(2)
    expect(r.out).toContain('fanout setup --yes --restart')
    const retry = await m.tty([
      ['Start over', down + enter],
      ['Which accounts', stop]
    ])
    expect(retry.code).toBe(1)
    expect(existsSync(m.path(pending))).toBe(false)
    expect(existsSync(m.path('.config/agent-ops/secrets.env'))).toBe(false)
  })
}

if (!process.env.SETUP_BINARY)
  test('choosing Claude again after Start over keeps the completed token', async () => {
    const m = pair()
    expect((await m.tty(choices.slice(0, 4), 80, 2)).signal).toBe('SIGKILL')
    const keys = '.config/agent-ops/secrets.env'
    const ino = statSync(m.path(keys)).ino
    m.file(settings, '{}')
    const r = await m.tty([['Start over', 'y'], choices[0], ...choices.slice(2, 4), [job, 'n']])
    expect(r.code, r.out).toBe(0)
    expect(r.out).not.toContain('Paste the token')
    expect(statSync(m.path(keys)).ino).toBe(ino)
    expect(m.read(config)).toContain('[accounts.claude]')
  })

test('a damaged pending note offers recovery without revealing its contents', async () => {
  const m = machine()
  m.bin('codex', codex)
  m.file(data + 'setup-pending.json', secret)
  const r = m.run('setup', '--yes')
  expect(r.code).toBe(2)
  expect(r.out).toContain('setup-pending.json')
  expect(r.out).toContain('fanout setup --yes --restart')
  const retry = await m.tty([
    ['Start over', 'y'],
    [confirm, enter],
    [job, 'n']
  ])
  expect(retry.code, retry.out).toBe(0)
  expect(m.read(config)).toContain('codex')
})
