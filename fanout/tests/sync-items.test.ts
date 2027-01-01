import { afterEach, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { scan, catalogId, checkManifest, itemHash, itemKind, manifestHash } from '../src/sync/items'
import { SyncError, type SharedFile } from '../src/sync/types'
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

const file: SharedFile = { mode: 0o644, sha256: 'a'.repeat(64) }
const doc = { kind: 'file', files: { '': file } }
const skill = '.agents/skills/demo'
const base = { schema: 1, setup: 'test-setup', key: 1, revision: 1 }
const id = '.agents/AGENTS.md'
const sha = (text: string) => createHash('sha256').update(text).digest('hex')

test('a signed setup has an exact schema, portable paths and resolvable links', () => {
  const files = { 'SKILL.md': file, 'bin/a b': { ...file, mode: 0o755 } }
  const valid = {
    ...base,
    items: { [id]: doc, '.codex/AGENTS.md': { kind: 'link', to: id }, [skill]: { kind: 'skill', files } }
  }
  const manifest = checkManifest(valid)
  expect<unknown>(manifest).toEqual(valid)
  expect(itemKind(id)).toBe('file')
  expect(itemKind(skill)).toBe('skill')
  expect(itemHash(manifest.items[skill])).toBe(sha('644 ' + file.sha256 + ' SKILL.md\n755 ' + file.sha256 + ' bin/a b'))
  expect(itemHash(manifest.items['.codex/AGENTS.md'])).toBe(sha('link ' + id))
  expect(manifestHash(Buffer.from('abc'))).toBe(sha('abc'))
  for (const bad of [
    '.claude/settings.json',
    '.claude/agents/a/b.md',
    '.agents/skills/fanout',
    '.agents/skills/.x',
    '.agents/docs/../x.md',
    '.agents/docs//x.md',
    '.agents/docs/x\n.md',
    '.agents/docs/.git/x.md'
  ])
    expect(() => itemKind(bad)).toThrow(SyncError)
  for (const bad of [
    null,
    [],
    { ...valid, extra: 1 },
    { ...valid, revision: true },
    { ...valid, key: 0 },
    { ...valid, setup: '' },
    { ...valid, schema: 2 },
    { ...valid, items: [] }
  ])
    expect(() => checkManifest(bad)).toThrow(SyncError)
  for (const items of [
    { [id]: { ...doc, mode: 0 } },
    { [id]: { kind: 'file', files: { '': { ...file, x: 1 } } } },
    { [id]: { kind: 'file', files: { '': { ...file, mode: 644 } } } },
    { [id]: { kind: 'file', files: { '': { ...file, sha256: 'a' } } } },
    { [id]: { kind: 'link', to: '.codex/AGENTS.md' } },
    { [id]: { kind: 'link', to: id } },
    { [id]: doc, '.claude/X.md': { kind: 'link', to: id } },
    { [id]: doc, '.codex/AGENTS.md': { kind: 'link', to: id, files: {} } },
    { [skill]: doc },
    { [skill]: { kind: 'skill', files: {} } },
    { '.agents/docs/a.md': doc, '.agents/docs/A.md/b.md': doc },
    { '.agents/docs/a.md': doc, '.agents/docs/A.md': doc }
  ])
    expect(() => checkManifest({ ...base, items })).toThrow(SyncError)
  for (const name of [
    'bin',
    'BIN/c',
    'bin/A B',
    '\0',
    'a\tb',
    '../bad',
    'a\\b',
    '/b',
    'a//b',
    '.git/x',
    'x/../y',
    'C:/file'
  ]) {
    expect(() =>
      checkManifest({ ...base, items: { [skill]: { kind: 'skill', files: { ...files, [name]: file } } } })
    ).toThrow(SyncError)
  }
})

let root: string
afterEach(() => {
  if (root) rmSync(root, { recursive: true, force: true })
})
function fixture() {
  root = mkdtempSync(join(tmpdir(), 'scan-'))
  const home = join(root, 'home')
  const write = (name: string, text: string | Buffer = 'abc') => {
    const path = join(home, name)
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, text)
    return path
  }
  return { home, write }
}
test('scan follows only supported links, keeps skill bytes and projects the private catalog', async () => {
  const { home, write } = fixture()
  write(id, home + '/x ' + home + '2 ' + home + '.old\r\n')
  write('.agents/docs/sub/a.md')
  write('.claude/commands/a/b.md')
  write('.claude/agents/a.md')
  write('.claude/RTK.md')
  write('.claude/agents/sub/a.md')
  write('.agents/docs/old.bak.md')
  write('.agents/docs/literal.md', '@HOME@')
  write('.agents/skills/fanout/SKILL.md')
  write('.agents/skills/.other/SKILL.md')
  write(skill + '/SKILL.md', home)
  const tool = write(skill + '/bin/tool')
  chmodSync(tool, 0o711)
  symlinkSync(tool, join(home, skill, 'alias'))
  write(skill + '/.extra')
  write(skill + '/node_modules/pkg')
  write(skill + '/.git/config')
  write(skill + '/.venv/python')
  write(skill + '/x.pyc')
  write('.codex/skills/broken/SKILL.md')
  symlinkSync(tool, join(home, '.codex/skills/broken/escape'))
  symlinkSync(join(home, skill), join(home, '.codex/skills/demo'))
  symlinkSync('../.agents/AGENTS.md', join(home, '.codex/AGENTS.md'))
  symlinkSync(write('CS/project'), join(home, '.codex/skills/out'))
  const path = write(
    '.config/agent-ops/catalog.csv',
    'harness,model,billing,tier,data_class,note,extra\nx,y,paid,3,any,"a,b",private\n'
  )
  const s = scan(home, path)
  expect(Object.keys(s.items).sort()).toEqual(
    [
      skill,
      id,
      '.agents/docs/sub/a.md',
      '.claude/commands/a/b.md',
      '.claude/agents/a.md',
      '.claude/RTK.md',
      '.codex/skills/demo',
      '.codex/AGENTS.md',
      catalogId
    ].sort()
  )
  expect(s.items['.codex/AGENTS.md']).toEqual({ kind: 'link', to: id })
  expect(s.items['.codex/skills/demo']).toEqual({ kind: 'link', to: skill })
  expect(s.omitted['.codex/skills/broken']).toBeTruthy()
  expect(s.omitted['.agents/docs/literal.md']).toBeTruthy()
  expect(s.items[skill]).toEqual({
    kind: 'skill',
    files: {
      'SKILL.md': { ...file, sha256: sha(home) },
      '.extra': { ...file, sha256: sha('abc') },
      alias: { mode: 0o755, sha256: sha('abc') },
      'bin/tool': { mode: 0o755, sha256: sha('abc') }
    }
  })
  const read = async (id: string) => (await s.read(id, [''])).get('')!.toString()
  expect(await read(id)).toBe('@HOME@/x ' + home + '2 ' + home + '.old\r\n')
  expect(await read(catalogId)).toContain('"a,b"')
  expect(await read(catalogId)).not.toMatch(/private|billing|paid|any/)
  write(id, 'changed')
  await expect(read(id)).rejects.toThrow(SyncError)
})
test('unsafe trees and oversized files never enter a scan', () => {
  const { home, write } = fixture()
  const big = write(id)
  truncateSync(big, 20 * 1024 ** 2 + 1)
  const outside = write('../elsewhere/docs/outside.md')
  symlinkSync(dirname(outside), join(home, '.agents/docs'))
  write(skill + '/SKILL.md')
  write(skill + '/x')
  write(skill + '/X')
  const result = scan(home, false)
  expect(Object.keys(result.items)).toHaveLength(0)
  expect(Object.keys(result.omitted)).toEqual(expect.arrayContaining([id, skill, '.agents/docs']))
})
test('unchanged scan of a 115 MB skill takes less than two seconds', () => {
  const { home, write } = fixture()
  const block = Buffer.alloc(32768, 65)
  write(skill + '/SKILL.md')
  for (let n = 0; n < 3530; n++) write(skill + '/files/' + n, block)
  const first = scan(home, false)
  const start = performance.now()
  const second = scan(home, false)
  const elapsed = performance.now() - start
  console.log('3531 files, scan ms', Math.round(elapsed))
  expect(elapsed).toBeLessThan(2000)
  expect(second.items[skill]).toEqual(first.items[skill])
  expect(Object.keys((second.items[skill] as { files: object }).files)).toHaveLength(3531)
}, 15000)

test('manifest limits cover all files across skills, and links must terminate', () => {
  const files: Record<string, SharedFile> = { 'SKILL.md': file }
  for (let i = 1; i < 10000; i++) files[String(i)] = file
  expect(() => checkManifest({ ...base, items: { [skill]: { kind: 'skill', files }, [id]: doc } })).toThrow(SyncError)
  const other = '.codex/skills/demo'
  expect(() =>
    checkManifest({ ...base, items: { [skill]: { kind: 'link', to: other }, [other]: { kind: 'link', to: skill } } })
  ).toThrow(SyncError)
})
test('a home symlink is allowed but a file under an outside parent is omitted', async () => {
  const { home, write } = fixture()
  const alias = join(root, 'alias')
  symlinkSync(home, alias)
  write(id, alias + '/example')
  const out = write('../outside/agents/a.md')
  symlinkSync(dirname(dirname(out)), join(home, '.claude'))
  const result = scan(alias, true)
  expect((await result.read(id, [''])).get('')!.toString()).toBe('@HOME@/example')
  expect(result.items['.claude/agents/a.md']).toBeUndefined()
  expect(result.omitted['.claude/agents']).toBeTruthy()
})

test('the source projects only portable settings and rechecks them when read', async () => {
  const { home, write } = fixture()
  const shared = '.config/agent-ops/settings.shared.json'
  const codex = '.codex/config.toml'
  write(shared, 'ignored')
  write(
    codex,
    `model = "private"
model_verbosity = "medium"
developer_instructions = """
See ${home}/rules
"""
[mcp_servers.on]
command = "private"
[mcp_servers.off]
enabled = false
command = "private"
[[skills.config]]
path = "${home}/.agents/skills/group/tool/SKILL.md"
enabled = false
[[skills.config]]
path = "alias"
enabled = false
`
  )
  write(
    '.omp/agent/config.yml',
    'modelRoles:\n  smol: demo/b\n  custom: private\nenabledModels:\n  - demo/b\ntheme: private\n'
  )
  const s = scan(home)
  expect(Object.keys(s.items)).toEqual([shared])
  const read = async () => (await s.read(shared, [''])).get('')!.toString()
  expect(JSON.parse(await read())).toEqual({
    codex: {
      model_verbosity: 'medium',
      developer_instructions: 'See @HOME@/rules\n',
      disable_mcp: ['off'],
      disable_skills: ['group/tool']
    },
    omp: { smol: 'demo/b', enabledModels: ['demo/b'] }
  })
  write(codex, 'model_verbosity = "low"')
  await expect(read()).rejects.toThrow(SyncError)
  for (const bad of ['developer_instructions = "@HOME@"', 'model_verbosity = "private']) {
    write(codex, bad)
    const next = scan(home)
    expect(next.items[shared]).toBeUndefined()
    expect(next.omitted[shared]).toBeTruthy()
    expect(next.omitted[shared]).not.toContain('private')
  }
  rmSync(join(home, '.omp'), { recursive: true })
  write(codex, `[[skills.config]]\npath = "${home}/.agents/skills/../../escape/SKILL.md"\nenabled = false`)
  const next = scan(home)
  expect(next.items[shared]).toBeUndefined()
  expect(next.omitted['Codex: skill ../../escape']).toBeTruthy()
})
