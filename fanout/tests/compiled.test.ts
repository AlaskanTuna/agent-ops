import { afterAll, beforeAll, expect, test } from 'bun:test'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { sandbox, waitFor } from './helpers/sandbox'

const dir = mkdtempSync(join(tmpdir(), 'fanout-compiled-'))
const binary = join(dir, 'fanout')
const cli = join(import.meta.dir, '../src/cli.ts')

afterAll(() => rmSync(dir, { recursive: true, force: true }))
beforeAll(() => {
  const build = Bun.spawnSync([process.execPath, join(import.meta.dir, '../install/compile.ts'), '--out', dir])
  expect(build.exitCode, build.stderr.toString()).toBe(0)
  writeFileSync(join(dir, 'BUILD'), 'id=test-build\n')
}, 30000)

async function run(cmd: string[], env: Record<string, string>) {
  const p = Bun.spawn(cmd, { cwd: env.HOME, env, stdout: 'pipe', stderr: 'pipe' })
  const [code, stdout, stderr] = await Promise.all([
    p.exited,
    new Response(p.stdout).text(),
    new Response(p.stderr).text()
  ])
  return { code, stdout, stderr }
}

test('a build without a release key ignores runtime overrides', async () => {
  const result = await run([process.execPath, cli, 'update'], {
    HOME: dir,
    PATH: process.env.PATH!,
    RELEASE_KEY: 'fake',
    RELEASE_BASE: 'https://127.0.0.1:1'
  })
  expect(result.code).toBe(1)
  expect(result.stderr).toContain('Updates are not set up in this build.')
})

test('compiled fanout finishes a detached fake job', async () => {
  const sb = sandbox()
  sb.env.FANOUT_FAKE_WORKER = join(import.meta.dir, 'helpers/fake-worker.ts')
  const job = await run(
    [binary, 'run', '--brief', sb.brief(), '--dir', sb.repo, '--kind', 'transcribe', '--detach'],
    sb.env
  )
  expect(job.code, job.stdout).toBe(0)
  const id = job.stdout.split('\n')[0].slice(4)
  const result = await run([binary, 'wait', id, '--max', '5'], sb.env)
  expect(result.code).toBe(0)
  expect(result.stdout).toContain('outcome=ok')
  expect(sb.ledger()).toContainEqual(expect.objectContaining({ event: 'job_end', root: id, outcome: 'ok' }))
}, 15000)

test('compiled fanout starts lazy upkeep', async () => {
  const sb = sandbox()
  delete sb.env.FANOUT_NO_LAZY
  delete sb.env.FANOUT_LAZY_LOG
  sb.env.FANOUT_TEST_STEPS = 'ok'
  expect((await run([binary, 'status', '--brief'], sb.env)).code).toBe(0)
  await waitFor(() => existsSync(join(sb.home, 'status.json')) && !existsSync(join(sb.home, 'run/upkeep.lock')), 3000)
  expect(sb.ledger()).toContainEqual(expect.objectContaining({ event: 'upkeep', step: 'ok', status: 'ok' }))
})

test('compiled incidents use the BUILD beside the executable', async () => {
  const sb = sandbox()
  expect((await run([binary, 'incident', 'add', '--title', 't', '--what', 'w'], sb.env)).code).toBe(0)
  expect(sb.ledger().find((e) => e.event === 'incident')?.fanout_build).toBe('test-build')
})

for (const [mode, command] of Object.entries({ source: [process.execPath, cli], compiled: [binary] })) {
  test(`${mode} TCP probe handles open, closed and late listeners`, async () => {
    const home = mkdtempSync(join(dir, 'tcp-'))
    const log = join(home, 'lazy.log')
    const env = { HOME: home, FANOUT_HOME: home, FANOUT_LAZY_LOG: log }
    const listen = (port: number) => Bun.serve({ hostname: '127.0.0.1', port, fetch: () => new Response() })
    let server = listen(0)
    const port = server.port!
    const probe = (budget: number) => run([...command, '__probe-tcp', String(port), String(budget)], env)
    try {
      expect((await probe(100)).code).toBe(0)
      await server.stop(true)
      expect((await probe(100)).code).toBe(1)
      const waiting = probe(2000)
      await Bun.sleep(200)
      server = listen(port)
      expect((await waiting).code).toBe(0)
      expect(existsSync(log)).toBe(false)
      expect(existsSync(join(home, 'events'))).toBe(false)
    } finally {
      await server.stop(true)
    }
  })

  test(`${mode} model probe authenticates and fails silently on refusal or invalid JSON`, async () => {
    const home = mkdtempSync(join(dir, 'models-'))
    const token = crypto.randomUUID()
    const data = [{ id: 'local', owned_by: 'modelscope' }]
    let malformed = false
    const server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch(req) {
        if (new URL(req.url).pathname !== '/v1/models') return new Response(null, { status: 404 })
        if (req.headers.get('Authorization') !== `Bearer ${token}`) return new Response(token, { status: 401 })
        return malformed ? new Response(token) : Response.json({ data })
      }
    })
    const log = join(home, 'lazy.log')
    const env = { HOME: home, FANOUT_HOME: home, FANOUT_LAZY_LOG: log, FANOUT_MS_PORT: String(server.port) }
    const probe = (key: string) => run([...command, '__probe-models'], { ...env, FANOUT_MS_TOKEN: key })
    try {
      const failure = { code: 1, stdout: '', stderr: '' }
      expect(await probe(token)).toEqual({ code: 0, stdout: JSON.stringify(data) + '\n', stderr: '' })
      expect(await probe('wrong')).toEqual(failure)
      malformed = true
      expect(await probe(token)).toEqual(failure)
      expect((await run(command, { ...env, FANOUT_NO_LAZY: '1' })).stderr).not.toContain('__probe')
      expect(existsSync(log)).toBe(false)
      expect(existsSync(join(home, 'events'))).toBe(false)
    } finally {
      await server.stop(true)
    }
  })
}

test('compiled library and installed JS bundle give identical reports and insights', async () => {
  const ts = '2026-12-15T01:00:00Z'
  const sb = sandbox().at(ts)
  const job = { ts, job: 'a', harness: 'fake', model: 'f1-a', kind: 'transcribe' }
  sb.seed([
    { ...job, event: 'job_start' },
    { ...job, event: 'job_end', outcome: 'ok', cost_usd: 1 }
  ])
  const project = join(sb.home, 'projects', 'p')
  mkdirSync(project, { recursive: true })
  const turn = {
    type: 'assistant',
    timestamp: ts,
    sessionId: 's',
    message: { id: 'a', model: 'm', usage: { input_tokens: 5000 } }
  }
  writeFileSync(join(project, 'a.jsonl'), JSON.stringify(turn) + '\n')
  sb.env.CLAUDE_CONFIG_DIR = sb.home
  const out = join(dir, 'bundle')
  const build = await run(['bash', join(import.meta.dir, '../install/build.sh'), '--allow-dirty', '--out', out], sb.env)
  expect(build.code, build.stderr).toBe(0)
  const bundle = [process.execPath, join(out, readdirSync(out)[0], 'fanout.js')]
  const env = { ...sb.env, PATH: join(sb.home, 'bin'), FAKE_SECRET: 'private' }
  for (const [command, expected] of [
    ['report', 'fake\tf1-a\ttranscribe\t1\t1'],
    ['insights', '5k']
  ]) {
    const native = await run([binary, command], env)
    expect(native.code, native.stderr).toBe(0)
    expect(native.stdout).toContain(expected)
    expect((await run([...bundle, command], env)).code).toBe(1)
    const fallback = await run([...bundle, command], sb.env)
    expect(fallback).toEqual(native)
  }
  sb.bin('duckdb', '#!/bin/sh\n[ -z "$FAKE_SECRET$HOME$FANOUT_HOME" ] || exit 1\necho "[{}]"\n')
  expect((await run([...bundle, 'doctor'], env)).stdout).toContain('PASS duckdb: command')
  sb.bin('duckdb', '#!/bin/sh\necho "bad query" >&2\necho "details" >&2\nexit 1\n')
  expect((await run([...bundle, 'report'], env)).stderr).toBe('DuckDB query failed: bad query\n')
}, 30000)

test('missing or damaged native bindings leave pick working', async () => {
  const sb = sandbox()
  const env = { ...sb.env, PATH: join(sb.home, 'bin') }
  symlinkSync(Bun.which('git')!, join(env.PATH, 'git'))
  const lib = join(dir, 'lib')
  const backup = join(dir, 'backup')
  renameSync(lib, backup)
  try {
    for (const damaged of [false, true]) {
      if (damaged) {
        mkdirSync(lib)
        writeFileSync(join(lib, 'duckdb.node'), 'broken')
      }
      const result = await run([binary, 'report'], env)
      expect(result.code).toBe(1)
      expect(result.stderr).toContain('DuckDB is not available')
      expect((await run([binary, 'doctor'], env)).stdout).toContain('WARN duckdb:')
      const pick = await run([binary, 'pick', '--brief', sb.brief(), '--dir', sb.repo, '--kind', 'transcribe'], env)
      expect(pick.code, pick.stderr).toBe(0)
    }
  } finally {
    rmSync(lib, { recursive: true, force: true })
    renameSync(backup, lib)
  }
})

test('the query child sees PATH without the caller’s secret', async () => {
  const sb = sandbox()
  sb.env.PATH = join(sb.home, 'bin')
  writeFileSync(join(sb.home, '.env'), 'FAKE_SECRET=from-file\n')
  const entry = join(sb.home, 'entry.ts')
  writeFileSync(
    entry,
    `
    if (process.argv[2] === '__query') {
      console.error(JSON.stringify([process.env.PATH, process.env.FAKE_SECRET, process.env.HOME]))
      process.exit(1)
    }
    await import(${JSON.stringify(cli)})
  `
  )
  const result = await run([process.execPath, entry, 'report'], { ...sb.env, FAKE_SECRET: 'private' })
  expect(result.stderr).toContain(JSON.stringify([sb.env.PATH, null, null]))
})
