import { afterEach, expect, test } from 'bun:test'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
  renameSync,
  chmodSync,
  statSync,
  readlinkSync,
  readdirSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { makeKey, verify } from '../src/sync/trust'
import { checkManifest, manifestHash } from '../src/sync/items'
import { Repo } from '../src/sync/repo'
import { SyncError } from '../src/sync/types'
import { accept, publish, undo } from '../src/sync/publish'

const originalHome = process.env.HOME
let home: string
const doc = '.agents/AGENTS.md'
const skill = '.agents/skills/demo'
const held = '.agents/docs/held.md'
function write(id: string, text: string) {
  const path = join(home, id)
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, text)
  return path
}
function fixture() {
  home = mkdtempSync(join(tmpdir(), 'source-'))
  process.env.HOME = home
  const state = join(home, '.local/share/agent-ops/sync'),
    config = join(home, '.config/agent-ops/sync'),
    address = join(home, 'remote.git')
  const key = join(config, 'sign')
  const setup = { role: 'source', setup: 'test', key: 1, publicKey: makeKey(key), address }
  mkdirSync(state, { recursive: true, mode: 0o700 })
  writeFileSync(join(state, 'setup.json'), JSON.stringify(setup))
  expect(Bun.spawnSync(['git', 'init', '--bare', '--initial-branch=main', address], { cwd: home }).success).toBeTrue()
  const opts = { home, state, config, now: true }
  const reader = new Repo({ ...opts, state: join(home, 'reader'), address })
  async function remote() {
    const head = reader.fetch()!
    const [bytes, sig] = await reader.blobs(head, ['setup.json', 'setup.json.sig'])
    verify(setup.publicKey, bytes, sig)
    return { head, hash: manifestHash(bytes), ...checkManifest(JSON.parse(bytes.toString())) }
  }
  write(doc, home + '/a\r\n')
  return { opts, reader, remote, setup, key }
}
afterEach(() => {
  process.env.HOME = originalHome
  rmSync(home, { recursive: true, force: true })
})

function cutPush(when: 'before' | 'after', operation = 'publish') {
  const child = `
    const spawn=Bun.spawnSync
    Bun.spawnSync=(args,options)=>{
      if (!args.includes('push')) return spawn(args,options)
      if(process.env.CUT==='after') spawn(args,options)
      process.kill(process.pid,'SIGKILL')
    }
    const home=process.env.HOME
    const sync=await import('./publish')
    await sync[process.env.OPERATION]({home,state:home+'/.local/share/agent-ops/sync',config:home+'/.config/agent-ops/sync',now:true})
  `
  const proc = Bun.spawnSync([process.execPath, '-e', child], {
    cwd: join(import.meta.dir, '../src/sync'),
    env: { ...process.env, CUT: when, OPERATION: operation }
  })
  expect(proc.signalCode).toBe('SIGKILL')
}

test('publish, no-op offline, edit, remove, and recover a push interrupted before recording', async () => {
  const { opts, reader, remote, setup } = fixture()
  const tool = write(skill + '/run', 'script')
  chmodSync(tool, 0o755)
  write(skill + '/SKILL.md', 'demo')
  expect(await publish(opts)).toMatchObject({ state: 'published', revision: 1 })
  const first = await remote()
  expect((await reader.blobs(first.head, ['setup/' + doc]))[0].toString()).toBe('@HOME@/a\r\n')
  renameSync(setup.address, setup.address + '.offline')
  expect((await publish(opts)).state).toBe('current')
  renameSync(setup.address + '.offline', setup.address)
  const active = join(opts.state, 'source.json')
  write(doc, 'v2')
  rmSync(join(home, skill), { recursive: true })
  cutPush('after')
  const second = await remote()
  expect(reader.has(second.head, 'setup/' + skill + '/run')).toBeFalse()
  expect(JSON.parse(readFileSync(active, 'utf8')).pending).toEqual({
    hash: second.hash,
    revision: 2,
    commit: second.head
  })
  expect(await publish(opts)).toMatchObject({ state: 'current', revision: 2 })
  expect((await remote()).head).toBe(second.head)
})

test('one suspect skill and a broken doc stay back, approval binds to the held bytes', async () => {
  const { opts, reader, remote } = fixture()
  const token = 'gh' + 'p_' + 'secretdata'.repeat(3)
  write(skill + '/SKILL.md', 'clean')
  await publish(opts)
  write(skill + '/SKILL.md', '[x](' + token + ')')
  write(held, '[x](missing.md)')
  write(doc, 'new')
  const result = await publish(opts)
  expect(result.state).toBe('published')
  expect(result.held[skill].rule).toBe('possible secret')
  expect(result.held[held].rule).toBe('broken link')
  expect(JSON.stringify(result) + readFileSync(join(opts.state, 'notice.json'), 'utf8')).not.toContain(token)
  const second = await remote()
  expect(second.items[held]).toBeUndefined()
  expect((await reader.blobs(second.head, ['setup/' + skill + '/SKILL.md']))[0].toString()).toBe('clean')
  write(held, '[x](other.md)')
  await expect(accept(held, opts)).rejects.toThrow(SyncError)
  expect((await publish(opts)).state).toBe('held')
  expect((await accept(held, opts)).state).toBe('published')
  expect((await remote()).items[held]).toBeDefined()
  write(held, '[x](another.md)')
  expect((await publish(opts)).state).toBe('held')
})

test('quiet period covers removals, clock reversal and the four-item guard', async () => {
  const { opts } = fixture()
  for (let i = 0; i < 4; i++) write('.claude/' + i + '.md', 'text')
  const start = Date.now() + 100
  const auto = (delta: number) => publish({ ...opts, now: false, time: start + delta })
  expect((await auto(0)).state).toBe('waiting')
  expect((await auto(1800000)).state).toBe('published')
  rmSync(join(home, doc))
  expect((await auto(2000000)).state).toBe('waiting')
  expect((await auto(1000000)).state).toBe('waiting')
  expect((await auto(2800000)).state).toBe('published')
  rmSync(join(home, '.claude'), { recursive: true })
  expect((await auto(2900000)).state).toBe('held')
  expect((await publish(opts)).state).toBe('published')
})

test('undo restores home, modes, links and removed skills with a backup, then publishes a new revision', async () => {
  const { opts, remote } = fixture()
  const tool = write(skill + '/run', 'v1')
  chmodSync(tool, 0o755)
  write(skill + '/SKILL.md', 'demo')
  mkdirSync(join(home, '.codex'))
  const link = join(home, '.codex/AGENTS.md')
  symlinkSync('../' + doc, link)
  const first = await publish(opts)
  expect(first.revision).toBe(1)
  const before = await remote()
  await expect(undo(opts)).rejects.toThrow(SyncError)
  rmSync(link)
  write(doc, 'v2')
  write(held, 'added')
  rmSync(join(home, skill), { recursive: true })
  await publish(opts)
  const result = await undo(opts)
  expect(result.revision).toBe(3)
  expect((await remote()).items).toEqual(before.items)
  expect(readFileSync(join(home, doc), 'utf8')).toBe(home + '/a\r\n')
  expect(readFileSync(join(result.backup, doc), 'utf8')).toBe('v2')
  expect(readFileSync(join(result.backup, held), 'utf8')).toBe('added')
  expect(readlinkSync(link)).toBe('../' + doc)
  expect(existsSync(join(home, held))).toBeFalse()
  expect(statSync(tool).mode & 0o777).toBe(0o755)
  expect((await publish(opts)).state).toBe('current')
})

test('the lost signing key can be replaced using the last pinned setup', async () => {
  const { opts, key, setup, remote } = fixture()
  await publish(opts)
  const before = await remote()
  rmSync(key)
  write(doc, 'edited')
  await expect(publish(opts)).rejects.toThrow(/new-key/)
  rmSync(key + '.pub')
  const publicKey = makeKey(key)
  const previous = {
    setup: setup.setup,
    address: setup.address,
    key: 1,
    publicKey: setup.publicKey,
    revision: 1,
    hash: before.hash
  }
  Object.assign(setup, { publicKey, key: 2 })
  writeFileSync(join(opts.state, 'setup.json'), JSON.stringify({ ...setup, previous }))
  rmSync(join(opts.state, 'source.json'))
  expect((await publish(opts)).revision).toBe(2)
  expect((await remote()).key).toBe(2)
})

test('source refuses a valid but unexpected revision, a bad signature, and a lost manifest', async () => {
  const { opts, remote, setup } = fixture()
  await publish(opts)
  const active = readFileSync(join(opts.state, 'source.json'), 'utf8')
  write(doc, 'edited')
  await publish(opts)
  writeFileSync(join(opts.state, 'source.json'), active)
  await expect(publish(opts)).rejects.toThrow(/revision from another source/)
  const repo = new Repo({ ...opts, address: setup.address, state: join(home, 'other') })
  const parent = repo.fetch(true)
  repo.push(repo.commit(parent, [{ name: 'setup.json' }, { name: 'setup.json.sig', path: write('bad', 'bad') }]))
  await expect(publish(opts)).rejects.toThrow(/signature/)
  repo.push(repo.commit(repo.fetch(true), []))
  await expect(publish(opts)).rejects.toThrow(/missing/)
})

test('large publish streams a 3531-file skill and can reuse it when one doc changes', async () => {
  const { opts, remote } = fixture()
  write(skill + '/SKILL.md', 'demo')
  const block = Buffer.alloc(32768)
  for (let i = 0; i < 3530; i++) {
    block.writeInt32LE(i)
    writeFileSync(join(home, skill, '' + i), block)
  }
  expect((await publish(opts)).state).toBe('published')
  expect((await remote()).items[skill].kind).toBe('skill')
  const start = performance.now()
  expect((await publish(opts)).state).toBe('current')
  const elapsed = performance.now() - start
  console.log('unchanged publish ms', Math.round(elapsed))
  expect(elapsed).toBeLessThan(2000)
  write(doc, 'new')
  expect((await publish(opts)).revision).toBe(2)
}, 30000)

test('undo of shared catalog settings keeps the current private billing and mode', async () => {
  const { opts, remote } = fixture()
  const id = '.config/agent-ops/catalog.csv'
  const catalog = write(id, 'harness,model,tier,billing,note\nx,y,1,paid,"old,note"\n')
  chmodSync(catalog, 0o600)
  await publish(opts)
  const first = await remote()
  write(id, 'harness,model,tier,billing,note\nx,y,2,subscription,new\n')
  await publish(opts)
  await undo(opts)
  expect(readFileSync(catalog, 'utf8')).toContain('subscription')
  expect(statSync(catalog).mode & 0o777).toBe(0o600)
  expect((await remote()).items).toEqual(first.items)
}, 15000)

test('publishing a held target does not leave a new document pointing at missing content', async () => {
  const { opts, remote } = fixture()
  write(held, '[other](other.md)')
  write('.agents/docs/other.md', 'password=veryprivate123')
  const result = await publish(opts)
  expect(result.held[held]?.rule).toBe('broken link')
  expect((await remote()).items[held]).toBeUndefined()
})

test('undo checks every shared item and backs up edits with dropEdits', async () => {
  const { opts, remote, reader } = fixture()
  write(held, 'unchanged')
  await publish(opts)
  write(doc, 'second')
  await publish(opts)
  write(doc, 'my edit')
  await expect(undo(opts)).rejects.toThrow(/edit/)
  expect(readFileSync(join(home, doc), 'utf8')).toBe('my edit')
  write(doc, 'second')
  write(held, 'still editing')
  await expect(undo(opts)).rejects.toThrow(/drop-edits/)
  write(skill + '/SKILL.md', 'unpublished skill')
  write(skill + '/.env', 'local')
  const { backup } = await undo(opts, { dropEdits: true })
  expect(readFileSync(join(home, skill, '.env'), 'utf8')).toBe('local')
  expect(readFileSync(join(backup, held), 'utf8')).toBe('still editing')
  const latest = await remote()
  expect((await reader.blobs(latest.head, ['setup/' + held]))[0].toString()).toBe('unchanged')
  expect(readFileSync(join(home, held), 'utf8')).toBe('unchanged')
}, 15000)

test('interruption while replacing a signing key recovers only the expected manifest', async () => {
  const { opts, setup, key } = fixture()
  await publish(opts)
  rmSync(key)
  rmSync(key + '.pub')
  setup.publicKey = makeKey(key)
  setup.key++
  writeFileSync(join(opts.state, 'setup.json'), JSON.stringify(setup))
  cutPush('after')
  expect(await publish(opts)).toMatchObject({ revision: 2, state: 'current' })
})

test('retry before push removes an interrupted private snapshot and keeps the revision number', async () => {
  const { opts } = fixture()
  await publish(opts)
  write(doc, 'v2')
  cutPush('before')
  const snapshots = () => readdirSync(opts.state).filter((name) => name.startsWith('snapshot-'))
  expect(snapshots()).toHaveLength(1)
  expect(JSON.parse(readFileSync(join(opts.state, 'source.json'), 'utf8')).pending.revision).toBe(2)
  expect(await publish(opts)).toMatchObject({ revision: 2, state: 'published' })
  expect(snapshots()).toHaveLength(0)
})

test('an interrupted undo reverts before push or finishes after push', async () => {
  const { opts } = fixture()
  await publish(opts)
  write(doc, 'two')
  await publish(opts)
  cutPush('before', 'undo')
  expect(await publish(opts)).toMatchObject({ state: 'current', revision: 2 })
  expect(readFileSync(join(home, doc), 'utf8')).toBe('two')
  cutPush('after', 'undo')
  expect(await publish(opts)).toMatchObject({ state: 'current', revision: 3 })
  expect(readFileSync(join(home, doc), 'utf8')).toBe(home + '/a\r\n')
}, 15000)

test('both instruction files omit actual local notes and undo renders them again', async () => {
  const { opts, reader, remote } = fixture()
  const notes = 'my private note\n'
  write('.config/agent-ops/local.md', notes)
  const ids = [doc, '.claude/CLAUDE.md']
  for (const id of ids) write(id, home + '/a\n\n' + notes)
  await publish(opts)
  const first = await remote()
  for (const id of ids) {
    expect((await reader.blobs(first.head, ['setup/' + id]))[0].toString()).toBe('@HOME@/a\n')
    write(id, 'second\n\n' + notes)
  }
  await publish(opts)
  await undo(opts)
  write('.config/agent-ops/local.md', 'different')
  for (const id of ids) write(id, readFileSync(join(home, id), 'utf8') + 'more\n')
  await publish(opts)
  const latest = await remote()
  for (const id of ids)
    expect((await reader.blobs(latest.head, ['setup/' + id]))[0].toString()).toBe('@HOME@/a\nmore\n')
})

test('login files hold a whole skill even behind an alias and cannot be accepted', async () => {
  const { opts, remote } = fixture()
  write(skill + '/SKILL.md', 'clean')
  for (const name of ['.env.example', '.env.sample', '.env.template']) write(skill + '/' + name, 'safe')
  await publish(opts)
  const first = await remote()
  expect(first.items[skill]).toBeDefined()
  for (const name of [
    '.env',
    '.env.test',
    'file.pem',
    'test.key',
    'id_rsa',
    'id_ed25519',
    'id_ecdsa_sk',
    'auth.json',
    '.credentials.json',
    'credentials.json',
    'settings.local.json',
    '.netrc',
    '.npmrc'
  ]) {
    const path = write(skill + '/' + name, 'private contents')
    const out = await publish(opts)
    expect(out.held[skill]?.rule).toBe('login file')
    expect(JSON.stringify(out)).not.toContain('private contents')
    await expect(accept(skill, opts)).rejects.toThrow(/login file/)
    rmSync(path)
  }
  const target = write(skill + '/.venv/auth.json', 'hidden')
  symlinkSync(target, join(home, skill, 'example'))
  write(doc, 'new')
  expect((await publish(opts)).held[skill]?.rule).toBe('login file')
  await expect(accept(skill, opts)).rejects.toThrow(/login file/)
  expect((await remote()).items[skill]).toEqual(first.items[skill])
})

function git(cwd: string, ...args: string[]) {
  const proc = Bun.spawnSync(['git', ...args], { cwd })
  expect(proc.success).toBeTrue()
  return proc.stdout.toString().trim()
}

test('source pins two commits locally and ignores rewritten ancestry even on undo of undo', async () => {
  const { opts, remote, setup } = fixture()
  await publish(opts)
  const first = await remote()
  write(doc, 'second')
  await publish(opts)
  const second = await remote()
  expect(existsSync(join(opts.state, 'active.json'))).toBeFalse()
  const cache = join(opts.state, 'repo.git')
  const refs = git(cache, 'for-each-ref', '--format=%(objectname)')
  const saved = readFileSync(join(opts.state, 'source.json'), 'utf8')
  for (const { head, hash } of [first, second]) {
    expect(refs).toContain(head)
    expect(saved).toContain(head)
    expect(saved).toContain(hash)
  }
  const tree = git(setup.address, 'rev-parse', 'main^{tree}')
  const rewritten = git(
    setup.address,
    '-c',
    'user.name=test',
    '-c',
    'user.email=test@example.com',
    'commit-tree',
    tree,
    '-m',
    'rewrite'
  )
  git(setup.address, 'update-ref', 'refs/heads/main', rewritten)
  expect((await undo(opts)).revision).toBe(3)
  expect((await remote()).items).toEqual(first.items)
  expect((await undo(opts)).revision).toBe(4)
  expect((await remote()).items).toEqual(second.items)
  expect(readFileSync(join(home, doc), 'utf8')).toBe('second')
}, 15000)

test('older fetched revision reports a restored backup even with a pending push', async () => {
  const { opts, remote, setup } = fixture()
  await publish(opts)
  const first = await remote()
  write(doc, 'two')
  await publish(opts)
  const file = join(opts.state, 'source.json')
  const saved = JSON.parse(readFileSync(file, 'utf8'))
  writeFileSync(
    file,
    JSON.stringify({ ...saved, pending: { revision: 3, hash: 'a'.repeat(64), commit: '1'.repeat(40) } })
  )
  git(setup.address, 'update-ref', 'refs/heads/main', first.head)
  write(doc, 'third')
  await expect(publish(opts)).rejects.toThrow(/older.*backup.*agent-ops sync/i)
})

test('setup.json can reach five MB but cannot exceed it', async () => {
  const { opts, setup } = fixture()
  const repo = new Repo({ ...opts, address: setup.address })
  const file = write('manifest', ' '.repeat(5 * 1024 ** 2))
  const commit = () => repo.commit(undefined, [{ name: 'setup.json', path: file }])
  expect((await repo.blobs(commit(), ['setup.json']))[0].length).toBe(5 * 1024 ** 2)
  write('manifest', ' '.repeat(5 * 1024 ** 2 + 1))
  await expect(repo.blobs(commit(), ['setup.json'])).rejects.toThrow(SyncError)
})

test('replacement source keeps held and kept receiver versions until individually accepted', async () => {
  const { opts, remote, setup, key } = fixture()
  const deleted = '.claude/removed.md'
  write(deleted, 'old')
  write(held, 'original')
  await publish(opts)
  const { head, hash, ...manifest } = await remote()
  const previous = { setup: setup.setup, address: setup.address, publicKey: setup.publicKey, key: 1, revision: 1, hash }
  const active = join(opts.state, 'active.json')
  writeFileSync(
    active,
    JSON.stringify({ manifest, last: {}, owned: [], kept: [doc], held: [held, deleted], transaction: '123' })
  )
  rmSync(join(opts.state, 'source.json'))
  rmSync(key)
  rmSync(key + '.pub')
  setup.publicKey = makeKey(key)
  setup.key++
  writeFileSync(join(opts.state, 'setup.json'), JSON.stringify({ ...setup, previous }))
  rmSync(join(home, deleted))
  write(doc, 'kept here')
  write(held, 'held here')
  const first = await publish(opts)
  expect(first.revision).toBe(2)
  expect(Object.keys(first.held).sort()).toEqual([doc, held, deleted].sort())
  expect((await remote()).items).toEqual(manifest.items)
  rmSync(active)
  expect((await publish(opts)).state).toBe('held')
  await accept(held, opts)
  expect((await remote()).items[doc]).toEqual(manifest.items[doc])
  expect((await remote()).items[held]).not.toEqual(manifest.items[held])
  await accept(doc, opts)
  expect((await remote()).items[doc]).not.toEqual(manifest.items[doc])
  expect((await remote()).items[deleted]).toBeDefined()
  expect((await accept(deleted, opts)).removed).toEqual([deleted])
}, 15000)

test('busy targets, links and removals wait independently while quiet changes publish', async () => {
  const { opts, remote } = fixture()
  write(skill + '/SKILL.md', 'original')
  write(held, 'remove me')
  await publish(opts)
  const first = await remote()
  const link = '.codex/skills/demo'
  mkdirSync(dirname(join(home, link)), { recursive: true })
  symlinkSync(join(home, skill), join(home, link))
  write(doc, 'quiet')
  rmSync(join(home, held))
  const cutoff = Date.now() + 5
  await Bun.sleep(30)
  write(skill + '/SKILL.md', 'busy')
  const auto = (delta: number) => publish({ ...opts, now: false, time: cutoff + 1800000 + delta })
  expect(await auto(0)).toMatchObject({ state: 'published', removed: [] })
  const second = await remote()
  expect(second.items[doc]).not.toEqual(first.items[doc])
  expect(second.items[skill]).toEqual(first.items[skill])
  expect(second.items[held]).toEqual(first.items[held])
  expect(second.items[link]).toBeUndefined()
  expect((await auto(5000)).state).toBe('published')
  expect((await remote()).items[link]).toEqual({ kind: 'link', to: skill })
  expect((await auto(1800000)).removed).toEqual([held])
  expect((await remote()).items[held]).toBeUndefined()
}, 15000)

test('a skill losing over ten files and over half holds the whole automatic run', async () => {
  const { opts, remote } = fixture()
  write(skill + '/SKILL.md', 'test')
  for (let n = 0; n < 21; n++) write(skill + '/' + n, 'x')
  await publish(opts)
  const auto = () => publish({ ...opts, now: false, time: Date.now() + 2000000 })
  for (let n = 0; n < 11; n++) rmSync(join(home, skill, '' + n))
  expect((await auto()).state).toBe('published')
  for (let n = 0; n < 11; n++) write(skill + '/' + n, 'x')
  await publish(opts)
  for (let n = 0; n < 12; n++) rmSync(join(home, skill, '' + n))
  write(doc, 'new')
  expect((await auto()).state).toBe('held')
  expect((await remote()).revision).toBe(3)
  expect((await publish(opts)).revision).toBe(4)
}, 15000)

test('a dangling parent is unreadable, not proof that its files were removed', async () => {
  const { opts, remote } = fixture()
  write(skill + '/SKILL.md', 'demo')
  await publish(opts)
  const first = await remote()
  renameSync(join(home, '.agents'), join(home, 'offline'))
  symlinkSync('missing', join(home, '.agents'))
  write('.claude/other.md', 'ok')
  const result = await publish(opts)
  expect(result.removed).toEqual([])
  expect((await remote()).items[skill]).toEqual(first.items[skill])
})

const interruptedUndo = String.raw`
import {mock} from 'bun:test'
import * as ffi from 'bun:ffi'
import {writeFileSync} from 'node:fs'
const original = {...ffi}
const {HOME:home, ACTION:action} = process.env
const target = home+(['before','after'].includes(action)?'/.agents/skills/demo':'/.agents/AGENTS.md')
mock.module('bun:ffi',()=>({...original,dlopen(...args){
  const lib=original.dlopen(...args)
  const rename=lib.symbols.renameat2
  return {...lib,symbols:{renameat2(fd,a,fd2,b,flags){
    const from=a.toString().split('\0')[0],to=b.toString().split('\0')[0]
    if (action==='edit' && from===target) writeFileSync(target,'concurrent')
    if (action==='create' && to===target) writeFileSync(target,'concurrent')
    const result=rename(fd,a,fd2,b,flags)
    if(!result && ((action==='before' && from===target) || (action==='after' && to===target)))
      process.kill(process.pid,'SIGKILL')
    return result
  }}}
}}))
const {undo}=await import('./publish')
await undo({home,state:home+'/.local/share/agent-ops/sync',config:home+'/.config/agent-ops/sync'})
`

for (const action of ['before', 'after', 'edit', 'create'])
  test(
    'undo switch survives ' + action,
    async () => {
      const { opts } = fixture()
      write(skill + '/SKILL.md', 'one')
      await publish(opts)
      write(skill + '/SKILL.md', 'two')
      write(doc, 'two')
      await publish(opts)
      const proc = Bun.spawnSync([process.execPath, '-e', interruptedUndo], {
        cwd: join(import.meta.dir, '../src/sync'),
        env: { ...process.env, ACTION: action }
      })
      if (action === 'edit' || action === 'create') {
        expect(proc.stderr.toString()).toContain('agent-ops sync')
        expect(readFileSync(join(home, doc), 'utf8')).toBe('concurrent')
      } else {
        expect(proc.signalCode).toBe('SIGKILL')
        expect(await publish(opts)).toMatchObject({ state: 'current', revision: 2 })
        expect(readFileSync(join(home, doc), 'utf8')).toBe('two')
        expect(readFileSync(join(home, skill, 'SKILL.md'), 'utf8')).toBe('two')
        expect((await undo(opts)).revision).toBe(3)
      }
    },
    15000
  )

test('publish refuses an oversized manifest before it reaches the repository', async () => {
  const { opts, setup } = fixture()
  const prefix = skill + '/' + ('d'.repeat(225) + '/').repeat(8)
  write(skill + '/SKILL.md', 'large names')
  for (let n = 0; n < 2800; n++) write(prefix + n, 'x')
  await expect(publish(opts)).rejects.toThrow(/5 MB.*agent-ops sync/)
  expect(git(setup.address, 'for-each-ref')).toBe('')
}, 30000)

test('undo leaves items alone that were never shared', async () => {
  const { opts } = fixture()
  await publish(opts)
  write(doc, 'second')
  write('.agents/skills/held/SKILL.md', 'gh' + 'p_' + 'q7Rz2LmX9vKpT4wY'.repeat(2))
  expect(Object.keys((await publish(opts)).held)).toEqual(['.agents/skills/held'])
  await undo(opts)
  expect(readFileSync(join(home, doc), 'utf8')).not.toBe('second')
  write(doc, 'third')
  await publish(opts)
  await undo(opts, { dropEdits: true })
  expect(readFileSync(join(home, '.agents/skills/held/SKILL.md'), 'utf8')).toContain('q7Rz2')
}, 15000)

test('ok shares just the approved bytes while edits and four deletions wait', async () => {
  const { opts, remote } = fixture()
  for (let i = 0; i < 4; i++) write('.claude/' + i + '.md', 'original')
  write(held, '[link](missing.md)')
  await publish(opts)
  const first = await remote()
  write(doc, 'pending')
  rmSync(join(home, '.claude'), { recursive: true })
  const guard = await publish({ ...opts, now: false })
  expect(guard.state).toBe('held')
  expect(guard.held[held]?.rule).toBe('broken link')
  const result = await accept(held, opts)
  const second = await remote()
  expect(second.items[held]).toBeDefined()
  expect(second.items).toEqual({ ...first.items, [held]: second.items[held] })
  expect(result.removed).toEqual([])
})

test('unclosed or doubled notes markers hold only that instruction file', async () => {
  const { opts, remote } = fixture()
  const start = '<!-- agent-ops: notes for this machine -->'
  const end = '<!-- agent-ops: end of notes -->'
  await publish(opts)
  const first = await remote()
  for (const markers of [[start], [end], [start, start, end], [start, end, end], [start, end, start, end]]) {
    write(doc, markers.join('\nprivate\n'))
    write(held, markers.join(' '))
    expect((await publish(opts)).held[doc]?.rule).toContain('notes')
    expect((await remote()).items[doc]).toEqual(first.items[doc])
  }
}, 15000)

test('case collisions keep the published spelling and allow unrelated edits', async () => {
  const { opts, remote } = fixture()
  const first = '.agents/docs/guide.md'
  const second = '.agents/docs/Guide.md'
  write(first, 'original')
  await publish(opts)
  write(second, 'conflict')
  write(doc, 'second')
  const result = await publish(opts)
  expect(result.state).toBe('published')
  expect(result.omitted[second]).toContain(first)
  const latest = await remote()
  expect(latest.items[first]).toBeDefined()
  expect(latest.items[second]).toBeUndefined()
})

test('bad or empty shared settings never replace the last valid model list', async () => {
  const { opts, remote } = fixture()
  const file = '.config/agent-ops/catalog.csv'
  const id = '.config/agent-ops/catalog.shared.csv'
  write(file, 'harness,model,data_class\nx,y,public-only\n')
  await publish(opts)
  const first = await remote()
  for (const row of ['9,,,', '1,bad,,', '2,active,-1,', ',,,unknown', ',,,']) {
    write(file, 'harness,model,tier,status,price_in,data_class,billing\nx,y,' + row + ',free\n')
    write(doc, row)
    const result = await publish(opts)
    expect(result.omitted[id]).toBeTruthy()
    expect(result.state).toBe('published')
    expect((await remote()).items[id]).toEqual(first.items[id])
  }
}, 15000)

test('settings are checked for secrets, signed without private fields and undone into existing configs', async () => {
  const { opts, reader, remote } = fixture()
  const id = '.config/agent-ops/settings.shared.json'
  const codex = '.codex/config.toml'
  const omp = '.omp/agent/config.yml'
  const path = write(
    codex,
    `model_verbosity = 'low'
developer_instructions = "${home}/notes"
model = "private"
`
  )
  const yml = write(omp, 'modelRoles:\n  default: demo/a\nenabledModels:\n  - demo/a\n')
  write('.omp/agent/models.yml', 'providers:\n  demo:\n    apiKey: fixture\n')
  await publish(opts)
  const first = await remote()
  expect(Object.keys(first.items).sort()).toEqual([doc, id].sort())
  const [data] = await reader.blobs(first.head, ['setup/' + id])
  expect(data.toString()).not.toContain(home)
  expect(data.toString()).not.toContain('private')
  expect(reader.has(first.head, 'setup/' + codex)).toBeFalse()
  expect(existsSync(join(home, id))).toBeFalse()
  write(codex, 'developer_instructions = "sk-' + 'a7'.repeat(15) + '"')
  expect((await publish(opts)).held[id].rule).toBe('possible secret')
  const second = "model_verbosity = 'high' # keep\nmodel = 'new local'\n"
  write(codex, second)
  chmodSync(path, 0o644)
  write(omp, 'modelRoles:\n  default: demo/b\nenabledModels:\n  - demo/b\ntheme: mine\n')
  await publish(opts)
  write(codex, second.replace('high', 'medium'))
  await expect(undo(opts)).rejects.toThrow(/edit/)
  const { backup } = await undo(opts, { dropEdits: true })
  expect(readFileSync(join(backup, codex), 'utf8')).toBe(second.replace('high', 'medium'))
  expect(statSync(join(backup, codex)).mode & 0o777).toBe(0o600)
  expect(readFileSync(join(backup, '.personal'), 'utf8')).toContain(codex)
  expect(readFileSync(path, 'utf8')).toContain("model_verbosity = 'low' # keep")
  expect(Bun.TOML.parse(readFileSync(path, 'utf8'))).toMatchObject({
    model: 'new local',
    developer_instructions: home + '/notes'
  })
  expect(readFileSync(yml, 'utf8')).toBe('modelRoles:\n  default: demo/a\nenabledModels:\n  - demo/a\ntheme: mine\n')
  expect(existsSync(join(home, id))).toBeFalse()
  expect((await publish(opts)).state).toBe('current')
})

test('an interrupted settings undo rolls back before push and stays applied after push', async () => {
  const { opts } = fixture()
  const id = '.codex/config.toml'
  const path = write(id, 'model_verbosity = "low"')
  await publish(opts)
  write(id, 'model_verbosity = "high"')
  await publish(opts)
  cutPush('before', 'undo')
  expect((await publish(opts)).state).toBe('current')
  expect(readFileSync(path, 'utf8')).toBe('model_verbosity = "high"')
  cutPush('after', 'undo')
  expect((await publish(opts)).state).toBe('current')
  expect(readFileSync(path, 'utf8')).toBe('model_verbosity = "low"')
})

test('an interrupted settings undo puts the values back after another program wrote the config', async () => {
  const { opts, remote } = fixture()
  const id = '.codex/config.toml'
  const path = write(id, 'model_verbosity = "low"\ndeveloper_instructions = "old"\n')
  await publish(opts)
  write(id, 'model_verbosity = "high"\n')
  await publish(opts)
  const before = (await remote()).items
  cutPush('before', 'undo')
  const { backup } = JSON.parse(readFileSync(join(opts.state, 'source.json'), 'utf8')).undo
  const left = write('.codex/.agent-ops-settings-' + backup, 'a full copy')
  const undone = readFileSync(path, 'utf8')
  expect(undone).toContain('"low"')
  write(id, undone + '[projects.demo]\ntrust_level = "trusted"\n')
  expect((await publish(opts)).state).toBe('current')
  expect(existsSync(left)).toBeFalse()
  expect(Bun.TOML.parse(readFileSync(path, 'utf8'))).toMatchObject({
    model_verbosity: 'high',
    projects: { demo: { trust_level: 'trusted' } }
  })
  expect((await remote()).items).toEqual(before)
  write(id, 'model_verbosity = "medium"\n')
  expect((await publish(opts)).state).toBe('published')
}, 15000)

test('an unsupported model or skill name is left out by name and blocks neither settings nor undo', async () => {
  const { opts, remote, reader } = fixture()
  const id = '.config/agent-ops/settings.shared.json'
  const yml = '.omp/agent/config.yml'
  const models = 'enabledModels:\n  - demo/a\n'
  write('.omp/agent/models.yml', 'providers:\n  demo:\n    apiKey: fixture\n')
  write(yml, models)
  await publish(opts)
  write(yml, models + '  - ollama/qwen3:8b\n  - demo/b\n')
  write(
    '.codex/config.toml',
    `model_verbosity = "low"\n[[skills.config]]\npath = "${home}/.codex/skills/.system/x/SKILL.md"\nenabled = false\n`
  )
  const result = await publish(opts)
  expect(result.state).toBe('published')
  expect(Object.keys(result.omitted)).toEqual(
    expect.arrayContaining(['OMP: ollama/qwen3:8b', 'Codex: skill .codex/skills/.system/x'])
  )
  const [data] = await reader.blobs((await remote()).head, ['setup/' + id])
  expect(JSON.parse(data.toString())).toEqual({
    codex: { model_verbosity: 'low' },
    omp: { enabledModels: ['demo/a', 'demo/b'] }
  })
  await undo(opts)
  expect(Bun.YAML.parse(readFileSync(join(home, yml), 'utf8'))).toEqual({
    enabledModels: ['demo/a', 'ollama/qwen3:8b']
  })
}, 15000)

test('undo leaves a dropped setting alone without sharing it again on the next scan', async () => {
  const { opts, remote } = fixture()
  await publish(opts)
  const path = write('.codex/config.toml', 'model_verbosity = "medium"')
  await publish(opts)
  await undo(opts)
  expect(readFileSync(path, 'utf8')).toBe('model_verbosity = "medium"')
  expect((await publish(opts)).state).toBe('current')
  writeFileSync(path, 'model_verbosity = "low"')
  expect((await publish(opts)).state).toBe('published')
  expect((await remote()).items['.config/agent-ops/settings.shared.json']).toBeDefined()
})

test('an emptied document and a folder in its place are held, not shared', async () => {
  const { opts, remote } = fixture()
  write(held, 'text')
  await publish(opts)
  const before = (await remote()).items
  write(held, '')
  expect((await publish(opts)).held[held]?.rule).toBe('empty file')
  expect((await remote()).items).toEqual(before)
  rmSync(join(home, held))
  mkdirSync(join(home, held))
  expect((await publish(opts)).removed).toEqual([])
  expect((await remote()).items).toEqual(before)
  rmSync(join(home, held), { recursive: true })
  write(held, '')
  await publish(opts)
  expect((await accept(held, opts)).state).toBe('published')
  expect((await remote()).items[held]).not.toEqual(before[held])
}, 15000)

test('files changed by hand in the repository are put back, and other files there stay', async () => {
  const { opts, remote, reader } = fixture()
  await publish(opts)
  const address = join(home, 'remote.git')
  const git = (...args: string[]) =>
    Bun.spawnSync(['git', '-c', 'user.name=t', '-c', 'user.email=t', '-C', join(home, 'clone'), ...args], { cwd: home })
  function tamper(name: string) {
    Bun.spawnSync(['git', 'clone', '-q', address, join(home, 'clone')], { cwd: home })
    writeFileSync(join(home, 'clone', name), 'by hand')
    git('add', '-A')
    git('commit', '-qm', 'by hand')
    expect(git('push', '-q', 'origin', 'HEAD:main').success).toBeTrue()
    rmSync(join(home, 'clone'), { recursive: true })
  }
  const blob = async (name: string) => (await reader.blobs(reader.fetch()!, [name]))[0].toString()
  const original = await blob('setup/' + doc)
  const { revision } = await remote()
  tamper('README.md')
  tamper('setup/' + doc)
  expect(await blob('setup/' + doc)).toBe('by hand')
  expect((await publish(opts)).state).toBe('current')
  expect(await blob('setup/' + doc)).toBe(original)
  expect(await blob('README.md')).toBe('by hand')
  expect((await remote()).revision).toBe(revision)
  tamper('setup/' + doc)
  write(held, 'new')
  expect((await publish(opts)).state).toBe('published')
  expect(await blob('setup/' + doc)).toBe(original)
}, 20000)
