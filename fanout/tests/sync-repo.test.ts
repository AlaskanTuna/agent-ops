import { expect, test, afterEach, spyOn } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { makeKey, sign, verify } from '../src/sync/trust'
import { SyncError } from '../src/sync/types'
import { Repo, address } from '../src/sync/repo'
import { encode, decode } from '../src/sync/code'

let root: string
function temp() {
  root = mkdtempSync(join(tmpdir(), 'sync-repo-'))
  return root
}
afterEach(() => rmSync(root, { recursive: true, force: true }))

test('only the given Ed25519 key and setup namespace verify exact bytes', () => {
  const key = join(temp(), 'sign')
  const pub = makeKey(key)
  const other = makeKey(key + '2')
  const bytes = Buffer.from('signed\r\n')
  const signature = sign(key, bytes)
  verify(pub, bytes, signature)
  const wrong = Bun.spawnSync(['ssh-keygen', '-Y', 'sign', '-f', key, '-n', 'agent-ops-docs'], {
    cwd: root,
    stdin: bytes
  }).stdout
  for (const check of [
    () => makeKey(key),
    () => verify(pub, bytes, wrong),
    () => verify(other, bytes, signature),
    () => verify(pub, Buffer.from('signed\n'), signature),
    () => verify(other + '\nsetup ' + pub, bytes, signature)
  ])
    expect(check).toThrow(SyncError)
})

test('join codes carry only public fields and reject unsafe Git transports', () => {
  const data = {
    setup: 'demo',
    address: temp(),
    publicKey: makeKey(join(root, 'sign')),
    key: 1,
    revision: 2,
    hash: 'a'.repeat(64)
  }
  const code = encode(data)
  expect(code).toMatch(/^ao1_[\w-]+$/)
  expect(decode(code)).toEqual(data)
  for (const bad of ['ao1_', 'v2' + code, code + '=', code + '!']) expect(() => decode(bad)).toThrow(SyncError)
  for (const bad of [
    { key: 0 },
    { hash: 'none' },
    { private: 'secret' },
    { revision: 0 },
    { address: 'ext::tool' },
    { publicKey: 'ssh-ed25519 bad' }
  ]) {
    expect(() => decode('ao1_' + Buffer.from(JSON.stringify({ ...data, ...bad })).toString('base64url'))).toThrow(
      SyncError
    )
  }
  for (const url of ['ssh://git@host:222/path', 'https://github.com/team/repo', 'git@host:path', '/a repo'])
    expect(address(url)).toBe(url)
  for (const url of [
    '-u',
    'ext::foo',
    'host:path',
    'git@-o:path',
    'https://host/repo',
    'https://github.com.other/team/repo',
    'https://user:password@host/x',
    'ssh://git:pwd@host/path',
    'https://token@host/x',
    'file:///x',
    'git@host:',
    'git@host:a\nb'
  ])
    expect(() => address(url)).toThrow(SyncError)
})

test('bare plumbing preserves exact bytes, refuses oversized or missing blobs and stale pushes', async () => {
  const home = temp(),
    remote = join(home, 'remote.git')
  const opts = { home, address: remote, state: join(home, 'state'), config: join(home, 'keys') }
  const source = new Repo(opts)
  const run = Bun.spawnSync(['git', 'init', '--bare', '--initial-branch=main', remote], { cwd: home })
  expect(run.success).toBeTrue()
  expect(source.fetch(true)).toBeUndefined()
  const file = join(home, 'a file')
  writeFileSync(file, '*.md text eol=lf\n')
  const first = source.commit(undefined, [
    { name: '.gitattributes', path: file },
    { name: 'legacy', path: file }
  ])
  source.push(first)
  writeFileSync(file, 'x\r\n')
  const next = source.commit(source.fetch(true), [
    { name: 'setup/a.md', path: file },
    { name: 'setup/sub/b', path: file }
  ])
  source.push(next)
  const reader = new Repo({ ...opts, state: join(home, 'reader') })
  expect(reader.fetch()).toBe(next)
  const shallow = join(home, 'reader/repo.git/shallow')
  expect(existsSync(shallow)).toBeTrue()
  writeFileSync(shallow + '.lock', '')
  expect(reader.fetch(true)).toBe(next)
  expect(existsSync(shallow)).toBeFalse()
  const blobs = await reader.blobs(next, ['setup/a.md', 'setup/sub/b', 'legacy'])
  expect(blobs.map((x) => x.toString())).toEqual(['x\r\n', 'x\r\n', '*.md text eol=lf\n'])
  await expect(reader.blobs(next, ['setup/a.md'], 2)).rejects.toThrow(SyncError)
  await expect(reader.blobs(next, ['missing'])).rejects.toThrow(SyncError)
  const stale = reader.commit(first, [{ name: 'setup/a', path: file }])
  expect(() => reader.push(stale)).toThrow(SyncError)
})

test('malformed ports and Git helper syntax are rejected before opening a repository', () => {
  temp()
  for (const url of ['git@host::path', 'ssh://host:999999/path', 'https://host:70000/path'])
    expect(() => address(url)).toThrow(SyncError)
})

test('only fetch and push allow slow transfers past two minutes', () => {
  const home = temp()
  const repo = new Repo({ home, address: join(home, 'repo.git'), state: home, config: home })
  const spawn = spyOn(Bun, 'spawnSync')
  try {
    repo.push(repo.commit(undefined, []))
    repo.fetch(true)
    function limit(command: string) {
      return spawn.mock.calls.find(([args]) => Array.isArray(args) && args.includes(command))?.[1]?.timeout
    }
    expect(limit('fetch')).toBeGreaterThan(120000)
    expect(limit('push')).toBeGreaterThan(120000)
    expect(limit('rev-parse')).toBe(120000)
  } finally {
    spawn.mockRestore()
  }
})

test('a later fetch downloads only what changed, and old versions do not pile up', () => {
  const home = temp(),
    remote = join(home, 'remote.git')
  const opts = { home, address: remote, state: join(home, 'state'), config: join(home, 'keys') }
  const source = new Repo(opts)
  const git = (dir: string, ...args: string[]) =>
    Bun.spawnSync(['git', '-C', dir, ...args], { cwd: home }).stdout.toString()
  Bun.spawnSync(['git', 'init', '--bare', '--initial-branch=main', remote], { cwd: home })
  const files = Array.from({ length: 150 }, (_, i) => ({ name: 'setup/' + i, path: join(home, 'f' + i) }))
  for (const { path } of files) writeFileSync(path, path + Math.random())
  let head: string | undefined
  function publish() {
    head = source.commit(head, files)
    source.push(head)
  }
  publish()
  const reader = new Repo({ ...opts, state: join(home, 'reader') })
  const dir = join(home, 'reader/repo.git')
  // Count every stored copy: a full download again would store all 150 files twice.
  const stored = () => {
    const count = git(dir, 'count-objects', '-v')
    return Number(/^count: (\d+)/m.exec(count)![1]) + Number(/^in-pack: (\d+)/m.exec(count)![1])
  }
  reader.fetch()
  const full = stored()
  expect(full).toBeGreaterThan(150)
  reader.fetch()
  expect(stored()).toBe(full)
  for (let i = 0; i < 3; i++) {
    writeFileSync(files[0].path, 'edit ' + i)
    publish()
    expect(reader.fetch()).toBe(head)
  }
  expect(stored()).toBeLessThan(full + 20)
  writeFileSync(join(dir, 'objects/pack/tmp_pack_left'), 'x')
  reader.fetch()
  expect(existsSync(join(dir, 'objects/pack/tmp_pack_left'))).toBeFalse()
  reader.tidy(true)
  expect(stored()).toBeLessThanOrEqual(full)
  expect(git(dir, 'ls-tree', '-r', '--name-only', head!).trim().split('\n').length).toBe(150)
})
