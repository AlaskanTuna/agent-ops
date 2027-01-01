import { afterAll, beforeAll, expect, test } from 'bun:test'
import { DuckDBInstance } from '@duckdb/node-api'
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  truncateSync,
  unlinkSync,
  utimesSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const root = mkdtempSync(join(tmpdir(), 'insights-'))
const cli = join(import.meta.dir, '../src/cli.ts')
const marker = crypto.randomUUID()
afterAll(() => rmSync(root, { recursive: true, force: true }))
beforeAll(async () => {
  const build = await Bun.build({
    entrypoints: [cli],
    outdir: root,
    target: 'bun',
    external: ['@duckdb/node-api'],
    define: { 'process.env.FANOUT_JS_BUNDLE': '"1"' }
  })
  expect(build.success).toBe(true)
})

function line(id: string, tokens: number, sessionId = 'a') {
  return (
    JSON.stringify({
      type: 'assistant',
      sessionId,
      timestamp: '2026-12-15T01:00:00Z',
      message: { id, model: 'm', content: [{ type: 'text', text: marker }], usage: { input_tokens: tokens } }
    }) + '\n'
  )
}

function fixture() {
  const home = mkdtempSync(join(root, 'home-'))
  const project = join(home, "projects/it's nested/sub")
  mkdirSync(project, { recursive: true })
  const file = join(project, 'a.jsonl')
  const index = join(home, 'index/insights.duckdb')
  writeFileSync(file, line('a', 5000))
  async function run(data = home, config = home, fallback = false) {
    const p = Bun.spawn([process.execPath, fallback ? join(root, 'cli.js') : cli, 'insights'], {
      cwd: home,
      stdout: 'pipe',
      stderr: 'pipe',
      env: {
        HOME: home,
        FANOUT_HOME: data,
        CLAUDE_CONFIG_DIR: config,
        FANOUT_NO_LAZY: '1',
        PATH: process.env.PATH,
        FANOUT_NOW: '2026-12-16T00:00:00Z'
      }
    })
    const [code, stdout, stderr] = await Promise.all([
      p.exited,
      new Response(p.stdout).text(),
      new Response(p.stderr).text()
    ])
    return { code, stdout, stderr }
  }
  return { home, file, index, run }
}

test('incremental insights agrees with fresh builds and the command through transcript changes', async () => {
  const { home, file, index, run } = fixture()
  const other = join(home, 'projects/b.jsonl')
  const check = async (k: number, config = home) => {
    const actual = await run(home, config)
    expect(actual.code, actual.stderr).toBe(0)
    expect(actual.stdout).toMatch(new RegExp('tokens read\\s+' + k + 'k'))
    expect(existsSync(index)).toBe(true)
    expect(await run(mkdtempSync(join(root, 'fresh-')), config)).toEqual(actual)
    const direct = mkdtempSync(join(root, 'direct-'))
    expect(await run(direct, config, true)).toEqual(actual)
    expect(existsSync(join(direct, 'index'))).toBe(false)
    return actual
  }
  const stamp = 1700000000
  utimesSync(file, stamp, stamp)
  await check(5)
  appendFileSync(file, line('b', 3000))
  await check(8)
  writeFileSync(file, line('a', 6000))
  utimesSync(file, stamp, stamp)
  await check(6)
  writeFileSync(other, line('a', 9000))
  utimesSync(other, stamp, stamp)
  renameSync(other, file)
  await check(9)
  writeFileSync(file, line('a', 4000))
  utimesSync(file, stamp + 1, stamp + 1)
  await check(4)
  const second = join(home, 'projects/b/b.jsonl')
  mkdirSync(join(home, 'projects/b'))
  writeFileSync(second, line('a', 2000, 'z') + line('b', 3000) + line('b', 3000))
  const shared = await check(7)
  expect(shared.stdout).toMatch(/sessions\s+1/)
  expect(await run()).toEqual(shared)
  unlinkSync(file)
  await check(5)
  const next = fixture()
  writeFileSync(next.file, line('other', 12000))
  await check(12, next.home)
  unlinkSync(next.file)
  expect((await run(home, next.home)).code).toBe(1)
  renameSync(second, next.file)
  await check(5, next.home)
}, 30000)

test('the private index omits message text and unchanged transcripts stay unread', async () => {
  const { file, index, home, run } = fixture()
  const original = await run()
  expect(original.code, original.stderr).toBe(0)
  expect(statSync(join(home, 'index')).mode & 0o777).toBe(0o700)
  expect(statSync(index).mode & 0o777).toBe(0o600)
  expect(readFileSync(index).includes(marker)).toBe(false)
  utimesSync(file, 1, 1700000000)
  expect(await run()).toEqual(original)
  expect(statSync(file).atimeMs).toBeGreaterThan(1000)
  utimesSync(file, 1, 1700000000)
  expect(await run()).toEqual(original)
  expect(statSync(file).atimeMs).toBe(1000)
})

test('insights rebuilds a damaged or outdated index', async () => {
  const { index, run } = fixture()
  const original = await run()
  expect(original.code, original.stderr).toBe(0)
  truncateSync(index, 100)
  expect(await run()).toEqual(original)
  writeFileSync(index, 'broken')
  expect(await run()).toEqual(original)
  {
    using db = await DuckDBInstance.create(index)
    using c = await db.connect()
    await c.run('UPDATE schema_version SET version=0; DELETE FROM raw')
  }
  expect(await run()).toEqual(original)
})

test('insights rebuilds an index whose stored rows are damaged', async () => {
  const { index, run } = fixture()
  const original = await run()
  expect(original.code, original.stderr).toBe(0)
  // Both tables store the path. DuckDB notices this damage only when it reads the block.
  for (const find of ['indexOf', 'lastIndexOf'] as const) {
    const bytes = readFileSync(index)
    const at = bytes[find]('.jsonl')
    expect(at).toBeGreaterThan(0)
    bytes.fill(0x5a, at, at + 6)
    writeFileSync(index, bytes)
    expect(await run()).toEqual(original)
  }
})

test('a query leaves no temporary folder when it is stopped, and needs one to run', async () => {
  const tmp = mkdtempSync(join(root, 'tmp-'))
  const old = join(tmp, 'fanout-query-old')
  mkdirSync(old)
  utimesSync(old, 1700000000, 1700000000)
  const query = (TMPDIR: string, sql: string) =>
    Bun.spawn([process.execPath, cli, '__query'], {
      env: { PATH: process.env.PATH!, HOME: tmp, FANOUT_HOME: tmp, TMPDIR },
      stdin: Buffer.from(JSON.stringify({ sql })),
      stdout: 'ignore',
      stderr: 'pipe'
    })
  const slow = query(tmp, 'SELECT sum(a.range * b.range) FROM range(10000000) a, range(10000000) b')
  const folders = () => readdirSync(tmp).filter((name) => name.startsWith('fanout-query-'))
  while (folders().length !== 1 || existsSync(old)) await Bun.sleep(20)
  slow.kill('SIGTERM')
  expect(await slow.exited).not.toBe(0)
  expect(folders()).toEqual([])
  const failed = query(join(tmp, 'missing'), 'SELECT 1')
  expect(await failed.exited).toBe(1)
  expect(await new Response(failed.stderr).text()).toContain('ENOENT')
  expect(existsSync(join(tmp, 'events'))).toBe(false)
}, 10000)

test('concurrent builds finish and a held index reports busy after five seconds', async () => {
  const { index, run } = fixture()
  const [a, b] = await Promise.all([run(), run()])
  expect(a.code, a.stderr).toBe(0)
  expect(b).toEqual(a)
  using db = await DuckDBInstance.create(index)
  const start = Date.now()
  expect(await run()).toEqual({ code: 1, stdout: '', stderr: 'insights: the index is busy; try again\n' })
  expect(Date.now() - start).toBeGreaterThanOrEqual(4900)
}, 15000)

test('a failed refresh leaves the previous index intact across batches', async () => {
  const { file, run } = fixture()
  const stamp = 1700000000
  utimesSync(file, stamp, stamp)
  const original = await run()
  expect(original.code, original.stderr).toBe(0)
  writeFileSync(file, line('a', 9000))
  for (let i = 0; i < 130; i++) writeFileSync(file + i + '.jsonl', line('new' + i, 1000))
  const bad = file + 'bad.jsonl'
  writeFileSync(bad, line('bad', 5000).replace('5000', '"invalid"'))
  expect((await run()).code).toBe(1)
  unlinkSync(bad)
  writeFileSync(file, line('a', 5000))
  utimesSync(file, 1, stamp)
  const result = await run()
  expect(result.code, result.stderr).toBe(0)
  expect(result.stdout).toMatch(/tokens read\s+135k/)
  expect(statSync(file).atimeMs).toBe(1000)
}, 15000)
