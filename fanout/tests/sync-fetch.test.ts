import { afterEach, beforeEach, expect, test } from 'bun:test'
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { receiver } from '../src/sync/apply'
import { fetchSetup } from '../src/sync/fetch'
import { checkManifest, manifestHash } from '../src/sync/items'
import { Repo, type Folders } from '../src/sync/repo'
import { readState, recordSeen, stateDir, writeState, type Setup } from '../src/sync/state'
import { makeKey, sign } from '../src/sync/trust'
import { SyncError, type Manifest } from '../src/sync/types'

const original = process.env.HOME
const doc = '.agents/AGENTS.md'
const skill = '.agents/skills/demo'
const base: Manifest = { schema: 1, setup: 'one', key: 2, revision: 3, items: {} }
const bytes = (m: Manifest) => Buffer.from(JSON.stringify(m) + '\n')
const joined = { revision: 3, hash: manifestHash(bytes(base)) }
const sync = receiver(() => true)
let folders: Folders, setup: Setup, source: Repo, key: string, head: string | undefined

beforeEach(() => {
  const home = mkdtempSync(join(tmpdir(), 'sync-fetch-'))
  process.env.HOME = home
  folders = { home, state: stateDir(), config: join(home, '.config/agent-ops/sync') }
  const address = join(home, 'remote.git')
  expect(Bun.spawnSync(['git', 'init', '--bare', '--initial-branch=main', address], { cwd: home }).success).toBe(true)
  key = join(home, 'source/sign')
  setup = { role: 'receiver', address, publicKey: makeKey(key), setup: base.setup, key: base.key, joined }
  writeState('setup', setup)
  source = new Repo({ ...folders, state: join(home, 'source'), address })
  head = undefined
})

afterEach(() => {
  process.env.HOME = original
  rmSync(folders.home, { recursive: true, force: true })
})

function push(data: Buffer, blobs: string[] = [], content = Buffer.alloc(0), signature = sign(key, data)) {
  const path = join(folders.home, 'data')
  writeFileSync(path, content)
  writeFileSync(path + '.json', data)
  writeFileSync(path + '.sig', signature)
  head = source.commit(head, [
    { name: 'setup.json', path: path + '.json' },
    { name: 'setup.json.sig', path: path + '.sig' },
    ...blobs.map((name) => ({ name: 'setup/' + name, path }))
  ])
  source.push(head)
}

test('signature comes before parsing, then setup, key and the join revision and exact bytes', async () => {
  const bad = Buffer.from('private')
  push(bad, [], Buffer.alloc(0), sign(key, bytes(base)))
  await expect(fetchSetup(folders)).rejects.toThrow(/signature/i)
  push(bad)
  await expect(fetchSetup(folders)).rejects.toThrow(/^(?!.*private).*manifest.*agent-ops/i)
  for (const change of [{ setup: 'two' }, { key: 1 }, { key: 3 }, { revision: 2 }]) {
    push(bytes({ ...base, ...change }))
    await expect(fetchSetup(folders)).rejects.toThrow(SyncError)
  }
  push(Buffer.from(JSON.stringify(base)))
  await expect(fetchSetup(folders)).rejects.toThrow(/hash|conflict/i)
  push(bytes(base))
  const fetched = await fetchSetup(folders)
  expect(fetched.manifest).toEqual(base)
  expect(fetched.hash).toBe(joined.hash)
  expect(readdirSync(folders.state).sort()).toEqual(['repo.git', 'setup.json'])
  expect(readFileSync(join(folders.state, 'repo.git/shallow'), 'utf8').split('\n')).toContain(head!)
})

test('only apply advances the exact signed hash, which survives leaving and rejoining with an old code', async () => {
  const data = bytes({ ...base, revision: 5 })
  push(data)
  recordSeen('one', 1, 10, joined.hash)
  recordSeen('two', 2, 10, joined.hash)
  const fetched = await fetchSetup(folders)
  await sync.preview(fetched.manifest, fetched.read)
  expect(readState('seen')?.one[2]).toBeUndefined()
  await sync.apply(fetched.manifest, fetched.read)
  expect(readState('seen')?.one[2]).toEqual({ revision: 5, hash: manifestHash(data) })
  for (const name of ['setup.json', 'active.json']) rmSync(join(folders.state, name))
  writeState('setup', setup)
  for (const older of [bytes(base), Buffer.concat([data, Buffer.from(' ')])]) {
    push(older)
    await expect(fetchSetup(folders)).rejects.toThrow(SyncError)
  }
})

test('missing or changed blobs never advance seen', async () => {
  const expected = { mode: 0o644, sha256: manifestHash(Buffer.from('hello')) } as const
  const data = bytes({ ...base, revision: 4, items: { [doc]: { kind: 'file', files: { '': expected } } } })
  for (const blobs of [[], [doc]]) {
    push(data, blobs, Buffer.from('private'))
    const fetched = await fetchSetup(folders)
    await expect(sync.apply(fetched.manifest, fetched.read)).rejects.toThrow(/^(?!.*private).*agent-ops sync/)
    expect(readState('seen')).toBeUndefined()
  }
})

test('fetch and apply 3531 binary skill files from a local bare repo', async () => {
  const data = Buffer.alloc(32768, 255)
  data.write('@HOME@')
  const file = { mode: 0o755, sha256: manifestHash(data) } as const
  const names = ['SKILL.md', ...Array.from({ length: 3530 }, (_, i) => 'asset ' + i)]
  const files = Object.fromEntries(names.map((name) => [name, file]))
  push(
    bytes({ ...base, revision: 4, items: { [skill]: { kind: 'skill', files } } }),
    names.map((name) => join(skill, name)),
    data
  )
  const fetched = await fetchSetup(folders)
  expect((await sync.apply(fetched.manifest, fetched.read)).applied).toEqual([skill])
  expect(readFileSync(join(folders.home, skill, 'asset 3529'))).toEqual(data)
}, 60000)

test('a setup changed after fetch cannot be applied under the new key', async () => {
  push(bytes(base))
  const fetched = await fetchSetup(folders)
  writeState('setup', { ...setup, key: 3 })
  await expect(sync.apply(fetched.manifest, fetched.read)).rejects.toThrow(SyncError)
  expect(readState('seen')).toBeUndefined()
})

test('recovery completes the revision record offline before the next apply', async () => {
  const data = bytes(base)
  push(data)
  const fetched = await fetchSetup(folders)
  await sync.apply(fetched.manifest, fetched.read)
  const active = readState('active')!
  writeState('journal', { active, steps: [], hash: fetched.hash })
  rmSync(join(folders.state, 'seen.json'))
  rmSync(setup.address, { recursive: true })
  await sync.recover()
  expect(readState('seen')?.one[2]).toEqual(joined)
  expect(readState('journal')).toBeUndefined()
})

test('only receivers skip unknown signed IDs, still checking all names and recording the full hash', async () => {
  const future = '.config/agent-ops/future.json'
  const file = { mode: 0o644, sha256: manifestHash(Buffer.from('ok')) } as const
  const item = { kind: 'file', files: { '': file } } as const
  const next = { ...base, revision: 4, items: { [future]: item, [doc]: item } }
  expect(() => checkManifest(next)).toThrow(SyncError)
  push(bytes(next), [], Buffer.alloc(0), sign(key, bytes(base)))
  await expect(fetchSetup(folders)).rejects.toThrow(/signature/i)
  const invalid: Manifest['items'][] = [
    { '../future': item },
    { 'future/.git/config': item },
    { [future]: { kind: 'link' as const, to: '../outside' } },
    { [future]: { kind: 'skill' as const, files: { 'SKILL.md': file, '../outside': file } } },
    { [future]: item, [future.toUpperCase()]: item }
  ]
  for (const items of invalid) {
    push(bytes({ ...next, items }))
    await expect(fetchSetup(folders)).rejects.toThrow(/manifest/i)
  }
  push(bytes(next), [doc], Buffer.from('ok'))
  const result = await fetchSetup(folders)
  expect(result.manifest.items).toEqual({ [doc]: item })
  expect(result.omitted.join(' ')).toMatch(/update/i)
  expect((await sync.apply(result.manifest, result.read)).applied).toEqual([doc])
  expect(readState('seen')?.one[2].hash).toBe(manifestHash(bytes(next)))
})

test('a malformed settings item cannot edit configs or block the next signed revision', async () => {
  const id = '.config/agent-ops/settings.shared.json'
  for (const [i, codex] of [
    { disable_skills: ['../../outside'] },
    { model: 'private' },
    { model_verbosity: 'low' }
  ].entries()) {
    const data = Buffer.from(JSON.stringify({ codex }))
    const file = { mode: 0o644, sha256: manifestHash(data) } as const
    push(bytes({ ...base, revision: 4 + i, items: { [id]: { kind: 'file', files: { '': file } } } }), [id], data)
    const fetched = await fetchSetup(folders)
    const result = await sync.apply(fetched.manifest, fetched.read)
    expect(result.held.length).toBe(i === 2 ? 0 : 1)
  }
})
