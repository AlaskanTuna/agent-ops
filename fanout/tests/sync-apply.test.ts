import { afterEach, beforeEach, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { receiver } from '../src/sync/apply'
import { stateDir, readState } from '../src/sync/state'
import { itemHash } from '../src/sync/items'
import { SyncError, type Manifest, type ReadFiles, type Mode } from '../src/sync/types'

const original = process.env.HOME
let root: string
let home: string
const doc = '.agents/AGENTS.md'
const skill = '.agents/skills/demo'
const link = '.codex/AGENTS.md'
const other = '.agents/docs/other.md'
const path = (id: string) => join(home, id)
const read = (id: string) => readFileSync(path(id), 'utf8')
function put(id: string, content: string) {
  mkdirSync(dirname(path(id)), { recursive: true })
  writeFileSync(path(id), content)
}
const sha = (text: string | Buffer) => createHash('sha256').update(text).digest('hex')
const file = (s: string | Buffer, mode: Mode = 0o644) => ({ sha256: sha(s), mode })
const manifest = (revision = 1, items: Manifest['items'] = {}): Manifest => ({
  schema: 1,
  setup: 'test',
  key: 1,
  revision,
  items
})
const docs = (text: string, rev = 1) => manifest(rev, { [doc]: { kind: 'file', files: { '': file(text) } } })
const reader =
  (s: string | Buffer): ReadFiles =>
  async (_id, names) =>
    new Map(names.map((name) => [name, Buffer.from(s)]))
const allowed = (id: string) => [doc, skill, link, other].includes(id)
const held = (id: string, reason = /local/i) => ({ id, reason: expect.stringMatching(reason) })
const sync = receiver(allowed, reader('two'))

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'sync-apply-'))
  home = join(root, 'home')
  mkdirSync(home)
  process.env.HOME = home
})
afterEach(() => {
  process.env.HOME = original
  rmSync(root, { recursive: true, force: true })
})

test('preview from a bare repo has both texts only on request. Kept items wait until taken', async () => {
  const git = (...args: string[]) => {
    const r = Bun.spawnSync(['git', ...args], {
      cwd: root,
      env: { PATH: process.env.PATH, HOME: home, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' }
    })
    expect(r.exitCode).toBe(0)
    return r.stdout
  }
  git('init', '--bare', '.')
  writeFileSync(join(root, 'blob'), '@HOME@/one\n')
  const oid = git('hash-object', '-w', 'blob').toString().trim()
  const fromRepo: ReadFiles = async () => new Map([['', git('cat-file', 'blob', oid)]])
  put(doc, 'mine')
  chmodSync(path(doc), 0o600)
  put('.config/agent-ops/local.md', 'notes')
  const marked = (s: string) =>
    '\n\n<!-- agent-ops: notes for this machine -->\n' + s + '\n<!-- agent-ops: end of notes -->\n'
  const m = docs('@HOME@/one\n')
  expect(await sync.preview(m, fromRepo, true)).toEqual([
    { ...held(doc), state: 'held', local: 'mine', incoming: home + '/one' + marked('notes') }
  ])
  expect(await sync.preview(m, fromRepo)).toEqual([{ ...held(doc), state: 'held' }])
  expect(readState('active')).toBeUndefined()
  expect((await sync.apply(m, fromRepo)).held).toEqual([held(doc)])
  await sync.keep(doc)
  expect(await sync.apply(docs('two', 2), reader('two'))).toEqual({ applied: [], held: [], waiting: [doc] })
  expect(read(doc)).toBe('mine')
  expect((await sync.take(doc)).applied).toEqual([doc])
  expect(read(doc)).toBe('two' + marked('notes'))
  const folder = join(stateDir(), 'backups')
  const backup = join(folder, readdirSync(folder)[0], doc)
  expect(readFileSync(backup, 'utf8')).toBe('mine')
  expect(statSync(backup).mode & 0o777).toBe(0o600)
  put('.config/agent-ops/local.md', 'new')
  await sync.apply(docs('two', 2), reader('two'))
  expect(read(doc)).toBe('two' + marked('new'))
})

test('one conflict leaves the rest free to update. Forget removed edits and hold local deletions', async () => {
  const release = (n: number) =>
    manifest(n, {
      [doc]: { kind: 'file', files: { '': file(String(n)) } },
      [other]: { kind: 'file', files: { '': file(String(n)) } }
    })
  await sync.apply(release(1), reader('1'))
  put(doc, 'private')
  expect(await sync.apply(release(2), reader('2'))).toEqual({ held: [held(doc)], applied: [other], waiting: [] })
  expect(read(other)).toBe('2')
  unlinkSync(path(other))
  expect((await sync.apply(release(2), reader('2'))).held).toEqual([held(doc), held(other, /delet/i)])
  expect(existsSync(path(other))).toBe(false)
  await sync.apply(manifest(3), reader(''))
  expect(read(doc)).toBe('private')
  expect(readState('active')?.last).toEqual({})
  await sync.apply(release(4), reader('4'), { [doc]: 'take' })
  expect(read(doc)).toBe('4')
  chmodSync(path(doc), 0o755)
  await sync.apply(manifest(5), reader(''))
  expect(read(doc)).toBe('4')
  expect(existsSync(path(other))).toBe(false)
})

test('strict validation and full preflight before changes. Failure text never includes file data', async () => {
  const m = docs('next')
  const extra = { private: 'secret' }
  for (const bad of [
    { ...m, ...extra },
    { ...m, revision: 0 },
    manifest(1, { bad: m.items[doc] }),
    manifest(1, { [doc]: { ...m.items[doc], ...extra } }),
    manifest(1, { [doc]: { kind: 'file', files: { '': { ...file('next'), ...extra } } } }),
    manifest(1, { [link]: { kind: 'link', to: link } }),
    manifest(1, { [skill]: { kind: 'skill', files: { 'SKILL.md': file('next'), '../x': file('next') } } })
  ]) {
    await expect(sync.apply(bad, reader('next'))).rejects.toThrow(SyncError)
  }
  m.items[other] = m.items[doc]
  for (const broken of [
    reader('secret'),
    reader(Buffer.alloc(20 * 1024 ** 2 + 1)),
    async () => new Map(),
    async () => {
      throw Error('secret')
    }
  ]) {
    await expect(sync.apply(m, (id, n) => (id === doc ? reader('next')(id, n) : broken(id, n)))).rejects.toThrow(
      /^(?!.*secret).*agent-ops sync/
    )
    expect(existsSync(path(doc))).toBe(false)
    expect(readState('active')).toBeUndefined()
  }
})

test('home can be a link, parent cannot escape, different spellings of the same link match', async () => {
  symlinkSync(home, join(root, 'alias'))
  process.env.HOME = join(root, 'alias')
  const m = docs('hi')
  m.items[link] = { kind: 'link', to: doc }
  mkdirSync(path('.codex'))
  symlinkSync('../.agents/./AGENTS.md', path(link))
  put(doc, 'hi')
  chmodSync(path(doc), 0o644)
  expect((await sync.apply(m, reader('hi'))).held).toEqual([])
  expect(readlinkSync(path(link))).toBe('../.agents/./AGENTS.md')
  unlinkSync(path(link))
  symlinkSync(path(doc), path(link))
  expect(await sync.preview(m, reader('hi'))).toContainEqual({ id: link, state: 'equal' })
  symlinkSync(root, path('.agents/docs'))
  m.items[other] = m.items[doc]
  expect((await sync.apply(m, reader('hi'))).held).toEqual([held(other, /link/i)])
  expect(existsSync(join(root, 'other.md'))).toBe(false)
})

test('the hash uses sorted lines and preserves executable bits. Whole skills can change shape', async () => {
  const a = file('hello')
  const b = file('hello', 0o755)
  const m = manifest(1, { [skill]: { kind: 'skill', files: { 'bin/run': b, 'SKILL.md': a } } })
  expect(itemHash(m.items[skill])).toBe(sha('644 ' + a.sha256 + ' SKILL.md\n755 ' + b.sha256 + ' bin/run'))
  expect(itemHash({ kind: 'link', to: doc })).toBe(sha('link ' + doc))
  await sync.apply(m, reader('hello'))
  expect(statSync(path(skill + '/bin/run')).mode & 0o777).toBe(0o755)
  const next = manifest(2, { [skill]: { kind: 'skill', files: { bin: a, 'SKILL.md': a } } })
  await sync.apply(next, reader('hello'))
  expect(read(skill + '/bin')).toBe('hello')
  put(skill + '/unlisted', 'private')
  await sync.apply(manifest(3), reader(''))
  expect(read(skill + '/unlisted')).toBe('private')
})

test('hold a link whose parent is a link inside home, even on take', async () => {
  mkdirSync(path('instructions'))
  symlinkSync('instructions', path('.codex'))
  const m = docs('hi')
  m.items[link] = { kind: 'link', to: doc }
  expect((await sync.apply(m, reader('hi'))).held).toEqual([held(link, /link/i)])
  expect((await sync.take(link)).held).toEqual([held(link, /link/i)])
  expect(readdirSync(path('instructions'))).toEqual([])
  await sync.apply(docs('hi', 2), reader('hi'))
  expect(existsSync(path(link))).toBe(false)
  expect(read(doc)).toBe('hi')
})

test('a held target cannot send a new link outside the home', async () => {
  mkdirSync(path('.agents'))
  const outside = join(root, 'private')
  writeFileSync(outside, 'user')
  symlinkSync(outside, path(doc))
  const m = docs('changed')
  m.items[link] = { kind: 'link', to: doc }
  m.items[other] = m.items[doc]
  const result = await sync.apply(m, reader('changed'))
  expect(result.held).toContainEqual(held(link, /outside home/i))
  expect(read(other)).toBe('changed')
  expect((await sync.take(link)).held).toContainEqual(held(link, /outside home/i))
  expect(existsSync(path(link))).toBe(false)
  expect(read(doc)).toBe('user')
})

test('a parent that is a regular file holds only that item', async () => {
  put('.agents/docs', 'user')
  const m = docs('new')
  m.items[other] = m.items[doc]
  const result = await sync.apply(m, reader('new'))
  expect(result.held).toEqual([held(other, /parent/i)])
  expect(read('.agents/docs')).toBe('user')
  expect(read(doc)).toBe('new')
})

test('read-only folder leaves its version intact and can recover after repair', async () => {
  await sync.apply(docs('old'), reader('old'))
  chmodSync(path('.agents'), 0o500)
  try {
    await expect(sync.apply(docs('next', 2), reader('next'))).rejects.toThrow(SyncError)
    expect(read(doc)).toBe('old')
  } finally {
    chmodSync(path('.agents'), 0o700)
  }
  await sync.apply(docs('next', 2), reader('next'))
  expect(read(doc)).toBe('next')
})

test('a late bad blob leaves the previous skill intact and recovery can retry', async () => {
  const m = (n: number) =>
    manifest(n, { [skill]: { kind: 'skill', files: { 'SKILL.md': file(String(n)), a: file(String(n)) } } })
  await sync.apply(m(1), reader('1'))
  let calls = 0
  await expect(sync.apply(m(2), (id, n) => reader(++calls === 2 ? 'bad' : '2')(id, n))).rejects.toThrow(SyncError)
  await sync.recover()
  expect(read(skill + '/a')).toBe('1')
  await sync.apply(m(2), reader('2'))
  expect(read(skill + '/SKILL.md')).toBe('2')
})

test('retry finishes an interrupted first install when nothing was recorded or installed', async () => {
  let calls = 0
  await expect(sync.apply(docs('new'), (id, n) => reader(++calls === 2 ? 'bad' : 'new')(id, n))).rejects.toThrow(
    SyncError
  )
  expect(existsSync(path(doc))).toBe(false)
  expect((await sync.apply(docs('new'), reader('new'))).applied).toEqual([doc])
  expect(read(doc)).toBe('new')
})

test('rollback after a concurrent deletion stays absent on the next run', async () => {
  await sync.apply(docs('old'), reader('old'))
  let calls = 0
  const m = docs('next', 2)
  const result = await sync.apply(m, (id, names) => {
    if (++calls === 2) unlinkSync(path(doc))
    return reader('next')(id, names)
  })
  expect(result.held).toEqual([held(doc)])
  expect((await sync.apply(m, reader('next'))).held).toEqual([held(doc)])
  expect(existsSync(path(doc))).toBe(false)
})

test('local links through another in-home link stay equal if the source changes the target', async () => {
  put(doc, 'a')
  put(other, 'a')
  chmodSync(path(doc), 0o644)
  chmodSync(path(other), 0o644)
  symlinkSync(path(doc), path('alias'))
  mkdirSync(path('.codex'))
  symlinkSync(path('alias'), path(link))
  const m = docs('a')
  m.items[other] = m.items[doc]
  m.items[link] = { kind: 'link', to: doc }
  expect((await sync.apply(m, reader('a'))).held).toEqual([])
  m.items[link] = { kind: 'link', to: other }
  m.revision++
  expect((await sync.apply(m, reader('a'))).applied).toEqual([link])
  expect(readlinkSync(path(link))).toBe(path(other))
})

test('a new symlink under the stage cannot redirect a later file outside home', async () => {
  const files = { 'SKILL.md': file('a'), 'assets/sub/file': file('a') }
  const m = manifest(1, { [skill]: { kind: 'skill', files } })
  mkdirSync(join(root, 'sub'))
  let reads = 0
  const apply = sync.apply(m, async (id, names) => {
    if (++reads === 2) {
      const parent = path('.agents/skills')
      const { transaction } = readState('journal')!.active
      const stage = '.agent-ops-new-' + transaction + '-' + sha(skill).slice(0, 16)
      mkdirSync(join(parent, stage))
      symlinkSync(root, join(parent, stage, 'assets'))
    }
    return reader('a')(id, names)
  })
  await expect(apply).rejects.toThrow(SyncError)
  expect(existsSync(join(root, 'sub/file'))).toBe(false)
})

test('a matching private file at join stays owned after updates and source removal', async () => {
  put(doc, home + '/one')
  chmodSync(path(doc), 0o600)
  expect((await sync.apply(docs('@HOME@/one'), reader('@HOME@/one'))).held).toEqual([])
  expect(readState('active')?.owned).toEqual([doc])
  await sync.apply(docs('two', 2), reader('two'))
  await sync.apply(manifest(3), reader(''))
  expect(read(doc)).toBe('two')
})

test('an original matching file and a later local edit both survive routine backup rotation', async () => {
  put(doc, 'one')
  await sync.apply(docs('one'), reader('one'))
  await sync.apply(docs('two', 2), reader('two'))
  put(doc, 'my edit')
  await sync.apply(docs('three', 3), reader('three'))
  await sync.take(doc, reader('three'))
  for (let n = 4; n <= 14; n++) await sync.apply(docs(String(n), n), reader(String(n)))
  const folder = join(stateDir(), 'backups')
  const copies = readdirSync(folder).map((name) => readFileSync(join(folder, name, doc), 'utf8'))
  expect(copies).toHaveLength(12)
  expect(copies).toContain('one')
  expect(copies).toContain('my edit')
})

test('take restores a user deletion without an intervening apply', async () => {
  await sync.apply(docs('two'), reader('two'))
  await expect(sync.take(doc)).rejects.toThrow(SyncError)
  unlinkSync(path(doc))
  expect((await sync.take(doc)).applied).toEqual([doc])
  expect(read(doc)).toBe('two')
})

const demo = (revision: number) =>
  manifest(revision, {
    [skill]: { kind: 'skill', files: { 'SKILL.md': file(String(revision)), run: file(String(revision), 0o755) } }
  })

test('skill caches and non-execute permissions do not block an update', async () => {
  await sync.apply(demo(1), reader('1'))
  chmodSync(path(skill + '/run'), 0o700)
  for (const name of ['tmp/__pycache__/something', 'tmp/a.pyc', '.DS_Store']) put(skill + '/' + name, 'cache')
  expect((await sync.apply(demo(2), reader('2'))).applied).toEqual([skill])
})

for (const extra of ['.git', 'sub/node_modules', '.venv']) {
  test('hold changes and back up the whole folder on take with ' + extra, async () => {
    await sync.apply(demo(1), reader('1'))
    put(skill + '/' + extra + '/mine', 'private')
    const ino = statSync(path(skill)).ino
    expect((await sync.apply(demo(1), reader('1'))).held).toEqual([])
    expect((await sync.apply(demo(2), reader('2'))).held).toEqual([held(skill, /excluded|unshared/i)])
    expect(read(skill + '/SKILL.md')).toBe('1')
    expect((await sync.take(skill, reader('2'))).applied).toEqual([skill])
    const saved = join(stateDir(), 'backups', readState('active')!.transaction, skill)
    expect(statSync(saved).ino).toBe(ino)
    expect(readFileSync(join(saved, extra, 'mine'), 'utf8')).toBe('private')
    expect(read(skill + '/SKILL.md')).toBe('2')
  })
}

test('a held folder survives repeated removals until taken', async () => {
  await sync.apply(demo(1), reader('1'))
  put(skill + '/.git/config', 'local')
  for (const n of [2, 3])
    expect((await sync.apply(manifest(n), reader(''))).held).toEqual([held(skill, /excluded|unshared/i)])
  expect(read(skill + '/.git/config')).toBe('local')
  expect((await receiver(allowed).take(skill)).applied).toEqual([skill])
  expect(existsSync(path(skill))).toBe(false)
})

test('preview recovers offline under lock before reading a new item', async () => {
  let count = 0
  await expect(sync.apply(docs('one'), (id, n) => reader(++count === 2 ? 'bad' : 'one')(id, n))).rejects.toThrow(
    SyncError
  )
  expect(readState('journal')).toBeDefined()
  await sync.preview(docs('two', 2), async (id, n) => {
    expect(readState('journal')).toBeUndefined()
    expect(existsSync(join(stateDir(), 'lock'))).toBe(true)
    return reader('two')(id, n)
  })
  expect(readState('journal')).toBeUndefined()
})

test('an identical skill is not read from the repository again', async () => {
  const m = manifest(1, { [skill]: { kind: 'skill', files: { 'SKILL.md': file('two') } } })
  expect((await sync.apply(m, reader('two'))).applied).toEqual([skill])
  const unread: ReadFiles = async () => {
    throw new Error('read')
  }
  expect(await sync.apply({ ...m, revision: 2 }, unread)).toEqual({ applied: [], held: [], waiting: [] })
  put(skill + '/SKILL.md', 'mine')
  expect((await sync.apply({ ...m, revision: 3 }, reader('two'))).held).toEqual([held(skill)])
  expect(read(skill + '/SKILL.md')).toBe('mine')
})
