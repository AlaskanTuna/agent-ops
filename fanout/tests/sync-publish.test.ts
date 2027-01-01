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
  readlinkSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { makeKey, verify } from '../src/sync/trust'
import { checkManifest, manifestHash } from '../src/sync/items'
import { Repo } from '../src/sync/repo'
import { SyncError } from '../src/sync/types'
import { accept, publish, undo } from '../src/sync/publish'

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
  const state = join(home, 'state'),
    config = join(home, 'keys'),
    address = join(home, 'remote.git')
  const key = join(config, 'sign')
  const setup = { role: 'source', setup: 'test', key: 1, publicKey: makeKey(key), address }
  mkdirSync(state, { mode: 0o700 })
  write('state/setup.json', JSON.stringify(setup))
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
afterEach(() => rmSync(home, { recursive: true, force: true }))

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
  const active = join(opts.state, 'active.json')
  const old = JSON.parse(readFileSync(active, 'utf8'))
  write(doc, 'v2')
  rmSync(join(home, skill), { recursive: true })
  expect((await publish(opts)).revision).toBe(2)
  const second = await remote()
  expect(reader.has(second.head, 'setup/' + skill + '/run')).toBeFalse()
  write('state/active.json', JSON.stringify({ ...old, pending: second.hash }))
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
  const previous = { ...setup, revision: 1, hash: before.hash }
  Object.assign(setup, { publicKey, key: 2 })
  write('state/setup.json', JSON.stringify({ ...setup, previous }))
  rmSync(join(opts.state, 'active.json'))
  expect((await publish(opts)).revision).toBe(2)
  expect((await remote()).key).toBe(2)
})

test('source refuses a valid but unexpected revision, a bad signature, and a lost manifest', async () => {
  const { opts, remote, setup } = fixture()
  await publish(opts)
  const active = readFileSync(join(opts.state, 'active.json'), 'utf8')
  write(doc, 'edited')
  await publish(opts)
  write('state/active.json', active)
  await expect(publish(opts)).rejects.toThrow(/revision/)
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

test('undo affects only the revision being undone and refuses to overwrite fresh edits', async () => {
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
  await undo(opts)
  const latest = await remote()
  expect((await reader.blobs(latest.head, ['setup/' + held]))[0].toString()).toBe('unchanged')
  expect(readFileSync(join(home, held), 'utf8')).toBe('still editing')
}, 15000)

test('interruption while replacing a signing key recovers only the expected manifest', async () => {
  const { opts, setup, key, remote } = fixture()
  await publish(opts)
  const active = JSON.parse(readFileSync(join(opts.state, 'active.json'), 'utf8'))
  rmSync(key)
  rmSync(key + '.pub')
  setup.publicKey = makeKey(key)
  setup.key++
  write('state/setup.json', JSON.stringify(setup))
  await publish(opts)
  const second = await remote()
  write('state/active.json', JSON.stringify({ ...active, pending: second.hash }))
  expect(await publish(opts)).toMatchObject({ revision: 2, state: 'current' })
})

test('retry before push removes an interrupted private snapshot and keeps the revision number', async () => {
  const { opts } = fixture()
  await publish(opts)
  const active = JSON.parse(readFileSync(join(opts.state, 'active.json'), 'utf8'))
  write('state/active.json', JSON.stringify({ ...active, pending: '0'.repeat(64) }))
  const abandoned = write('state/snapshot-99999999-123-abcdef/leftovers', 'stale')
  write(doc, 'v2')
  expect(await publish(opts)).toMatchObject({ revision: 2, state: 'published' })
  expect(existsSync(abandoned)).toBeFalse()
})
