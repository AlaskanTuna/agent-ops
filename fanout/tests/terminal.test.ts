import { test, expect } from 'bun:test'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { sandbox, waitFor } from './helpers/sandbox'

const NO_PAID = 'harness,model,status\nfake2,f1-paid,retired\nfake3,f1-paid-b,retired\n'
const PAID_ONLY = 'harness,model,status\nfake,*,retired\nfake2,f1-c,retired\nfake3,f1-paid-b,retired\n'

function runArgs(sb: ReturnType<typeof sandbox>) {
  return [
    'run',
    '--brief',
    sb.brief('Rename foo in a.txt to bar, nothing else.'),
    '--dir',
    sb.repo,
    '--kind',
    'transcribe'
  ]
}

// A herdr desktop terminal sets HC_TERMINAL_ID (for example t1); fanout records it
// next to the caller so the sidebar can list the workers started from that pane.
test('every harness that calls fanout is traced to its terminal', async () => {
  const cases: [Record<string, string>, string][] = [
    [{ FANOUT_CALLER: '', FANOUT_SESSION: '', CLAUDECODE: '1', CLAUDE_CODE_SESSION_ID: 'abc' }, 'claude-code'],
    [{ FANOUT_CALLER: '', FANOUT_SESSION: '', CODEX_CI: '1' }, 'codex'],
    [{ FANOUT_CALLER: '', FANOUT_SESSION: '', OPENCODE: '1' }, 'opencode'],
    [{ FANOUT_CALLER: '', FANOUT_SESSION: '', ANTIGRAVITY_AGENT: '1' }, 'antigravity'],
    [{ FANOUT_CALLER: '', FANOUT_SESSION: '' }, 'unknown'],
    [{ FANOUT_CALLER: 'custom', FANOUT_SESSION: 's9' }, 'custom']
  ]
  for (const [extra, caller] of cases) {
    const sb = sandbox()
    await sb.fanout(runArgs(sb), { env: { ...extra, HC_TERMINAL_ID: 't99' } })
    const [start] = sb.ledger()
    expect(start.caller).toBe(caller)
    expect(start.terminal).toBe('t99')
  }
}, 60000)

test('a missing or malformed HC_TERMINAL_ID leaves the field out', async () => {
  const bad = [undefined, '', ' t1', 't 1', 't1\n', 'a/b', '../x', 'x'.repeat(65), 't1;rm']
  for (const value of bad) {
    const sb = sandbox()
    await sb.fanout(runArgs(sb), { env: { HC_TERMINAL_ID: value } })
    const [start] = sb.ledger()
    expect(Object.keys(start)).not.toContain('terminal')
  }
  const sb = sandbox()
  await sb.fanout(runArgs(sb), { env: { HC_TERMINAL_ID: 'x'.repeat(64) } })
  expect(sb.ledger()[0].terminal).toBe('x'.repeat(64))
}, 60000)

test('the terminal reaches job_start, job_end, every fallback and retry attempt', async () => {
  const sb = sandbox().at('2026-11-15T01:00:00Z')
  sb.catalogPrivate(NO_PAID)
  sb.script({ 'fake/f1-a': ['unknown_error', 'unknown_error'], 'fake/f1-b': ['rate_limited_reset'] })
  const r = await sb.fanout(runArgs(sb), { env: { HC_TERMINAL_ID: 't7' } })
  expect(r.code).toBe(0)
  const events = sb.ledger()
  const reasons = events.filter((e) => e.event === 'job_start').map((e) => e.reason)
  expect(reasons).toContain('retry')
  expect(reasons).toContain('fallback')
  const withSession = events.filter((e) => e.session !== undefined)
  expect(withSession.length).toBeGreaterThan(5)
  // wherever `session` travels, `terminal` travels with it
  for (const e of withSession) expect(e.terminal).toBe('t7')
  expect(events.filter((e) => e.event === 'job_end').every((e) => e.terminal === 't7')).toBe(true)
}, 60000)

test('ack, verdict and incident events carry the terminal', async () => {
  const sb = sandbox().at('2026-11-15T01:00:00Z')
  sb.catalogPrivate(NO_PAID)
  sb.script({ 'fake/f1-a': ['rate_limited_reset'] })
  const env = { HC_TERMINAL_ID: 't3' }
  const run = await sb.fanout(runArgs(sb), { env })
  const job = /FANOUT job=(\w+)/.exec(run.stdout)?.[1] as string
  const root = String(sb.ledger().find((e) => e.event === 'job_start')?.job)
  await sb.fanout(['ack', root], { env })
  await sb.fanout(['verdict', job, 'accepted'], { env })
  await sb.fanout(
    [
      'incident',
      'add',
      '--job',
      job,
      '--kind',
      'worker',
      '--severity',
      'low',
      '--title',
      't',
      '--what',
      'w',
      '--expected',
      'e'
    ],
    { env }
  )
  const incident = String(sb.ledger().find((x) => x.event === 'incident')?.id)
  await sb.fanout(['incident', 'resolve', incident, '--note', 'done'], { env })
  const events = sb.ledger()
  for (const name of ['reported', 'verdict', 'incident', 'incident_resolved']) {
    const e = events.find((x) => x.event === name)
    expect(e).toBeDefined()
    expect(e?.terminal).toBe('t3')
  }
}, 60000)

test('the reaper copies the terminal onto the orphan job_end it writes', async () => {
  if (!existsSync('/proc/1/stat')) return
  const sb = sandbox().at('2026-11-15T01:00:00Z')
  sb.catalogPrivate(PAID_ONLY)
  sb.script({ 'fake2/f1-paid': ['usage_then_sleep'] })
  sb.env.FAKE_SLEEP_S = '30'
  sb.env.HC_TERMINAL_ID = 't5'
  const pidfile = join(sb.home, 'pid')
  sb.env.FAKE_PIDFILE = pidfile
  const p = sb.start(runArgs(sb))
  await waitFor(() => {
    try {
      const logs = join(sb.home, 'logs')
      return readdirSync(logs).some((f) => f.endsWith('.log') && readFileSync(join(logs, f), 'utf8').includes('USAGE'))
    } catch {
      return false
    }
  }, 10000)
  process.kill(p.pid, 'SIGKILL')
  await p.done()
  await sb.fanout(['status', '--brief'], { env: { HC_TERMINAL_ID: undefined } })
  const orphan = sb.ledger().find((e) => e.event === 'job_end' && e.detail === 'orphaned lease')
  expect(orphan).toMatchObject({ session: 'S1', terminal: 't5' })
}, 60000)

test('old lines without the field still load, and a line with it breaks no reader', async () => {
  const sb = sandbox().at('2026-11-15T01:00:00Z')
  sb.catalogPrivate(NO_PAID)
  const base = { harness: 'fake', model: 'f1-a', caller: 'test', session: 'S1', repo: 'r' }
  sb.seed([
    {
      ts: '2026-11-14T01:00:00.000Z',
      event: 'job_start',
      job: 'OLD',
      root: 'OLD',
      kind: 'transcribe',
      attempt: 1,
      reason: 'initial',
      billing: 'subscription',
      ...base
    },
    { ts: '2026-11-14T01:00:05.000Z', event: 'job_end', job: 'OLD', root: 'OLD', outcome: 'ok', exit: 0, ...base },
    {
      ts: '2026-11-14T02:00:00.000Z',
      event: 'job_start',
      job: 'NEW',
      root: 'NEW',
      kind: 'transcribe',
      attempt: 1,
      reason: 'initial',
      billing: 'subscription',
      terminal: 't1',
      ...base
    },
    {
      ts: '2026-11-14T02:00:05.000Z',
      event: 'job_end',
      job: 'NEW',
      root: 'NEW',
      outcome: 'ok',
      exit: 0,
      terminal: 't1',
      ...base
    }
  ])
  const status = await sb.fanout(['status', '--brief'])
  expect(status.code).toBe(0)
  const run = await sb.fanout(runArgs(sb))
  expect(run.code).toBe(0)
  const report = await sb.fanout(['report', '--since', '30d'])
  expect(report.code).toBe(0)
  expect(report.stdout).toMatch(/^fake\tf1-a\ttranscribe\t3\t3\t/m)
}, 60000)

// FANOUT_DEPTH aside, a worker is a fresh, allowlisted environment: the pane's
// identity and its herdr control channel must not leak into it.
test('a worker never sees the herdr terminal variables', async () => {
  const sb = sandbox()
  sb.script({ 'fake/f1-a': ['print_env'] })
  const outFile = join(sb.home, 'env.txt')
  const r = await sb.fanout(runArgs(sb), {
    env: {
      FAKE_OUT: outFile,
      FAKE_FLAG: '1',
      HC_TERMINAL_ID: 't1',
      HC_TERMINAL_SOCKET: '/tmp/herdr-core.sock',
      HC_SCOPE: 'scope-a',
      HERDR_ENV: '1',
      HERDR_PANE_ID: 'p1',
      HERDR_SOCKET_PATH: '/tmp/herdr-test.sock',
      CLAUDE_CODE_SESSION_ID: 'sess-1'
    }
  })
  expect(r.code).toBe(0)
  const text = readFileSync(outFile, 'utf8')
  expect(text).toMatch(/^CLAUDE_CODE_SESSION_ID=sess-1$/m)
  expect(text).not.toMatch(/^HC_/m)
  expect(text).not.toMatch(/^HERDR_/m)
}, 60000)

// A pane that only looks at a job (status, wait) or reports it (ack) must not take it over.
test('status, wait and ack from another pane leave the job on the pane that started it', async () => {
  if (!existsSync('/proc/1/stat')) return
  const sb = sandbox().at('2026-11-15T01:00:00Z')
  sb.catalogPrivate(PAID_ONLY)
  sb.script({ 'fake2/f1-paid': ['usage_then_sleep'] })
  sb.env.FAKE_SLEEP_S = '30'
  const p = sb.start(runArgs(sb), { env: { HC_TERMINAL_ID: 't5' } })
  await waitFor(() => {
    try {
      const logs = join(sb.home, 'logs')
      return readdirSync(logs).some((f) => f.endsWith('.log') && readFileSync(join(logs, f), 'utf8').includes('USAGE'))
    } catch {
      return false
    }
  }, 10000)
  process.kill(p.pid, 'SIGKILL')
  await p.done()
  const other = { HC_TERMINAL_ID: 't9' }
  const job = String(sb.ledger().find((e) => e.event === 'job_start')?.job)
  await sb.fanout(['wait', job], { env: other })
  expect((await sb.fanout(['status', '--brief'], { env: other })).code).toBe(0)
  expect((await sb.fanout(['ack', job], { env: other })).code).toBe(0)
  const chain = sb.ledger().filter((e) => e.event !== 'reported')
  const orphan = chain.find((e) => e.event === 'job_end' && e.detail === 'orphaned lease')
  expect(orphan).toMatchObject({ terminal: 't5' })
  expect(chain.filter((e) => e.terminal !== undefined).every((e) => e.terminal === 't5')).toBe(true)
  expect(chain.filter((e) => e.event === 'job_start' || e.event === 'job_end').length).toBe(2)
  // the pane that reports is the pane that reported
  expect(sb.ledger().find((e) => e.event === 'reported')).toMatchObject({ terminal: 't9' })
}, 60000)

// Smoke tests and probes are fanout's own jobs: no pane started them, even when
// a person types `fanout upkeep` in one, or a pane's command starts the lazy run.
test('a manual upkeep inside a pane stamps no terminal on its jobs', async () => {
  const sb = sandbox().at('2026-11-15T01:00:00Z')
  const r = await sb.fanout(['upkeep'], {
    env: {
      HC_TERMINAL_ID: 't9',
      FANOUT_TEST_STEPS: 'probe',
      FANOUT_TEST_BRIEF: sb.brief('Extract the names from a.txt, nothing else.'),
      FANOUT_TEST_DIR: sb.repo
    }
  })
  expect(r.code).toBe(0)
  const events = sb.ledger()
  const jobs = events.filter((e) => e.event === 'job_start' || e.event === 'job_end')
  expect(jobs.length).toBeGreaterThan(1)
  expect(jobs.every((e) => e.caller === 'upkeep')).toBe(true)
  expect(events.some((e) => e.terminal !== undefined)).toBe(false)
}, 60000)

test('the lazy upkeep a pane starts stamps no terminal either', async () => {
  const sb = sandbox().at('2026-11-15T01:00:00Z')
  const r = await sb.fanout(['status', '--brief'], {
    env: {
      HC_TERMINAL_ID: 't9',
      FANOUT_NO_LAZY: undefined,
      FANOUT_TEST_STEPS: 'probe',
      FANOUT_TEST_BRIEF: sb.brief('Extract the names from a.txt, nothing else.'),
      FANOUT_TEST_DIR: sb.repo
    }
  })
  expect(r.code).toBe(0)
  // the detached child runs the probe job in the background
  await waitFor(() => sb.ledger().some((e) => e.event === 'job_end' && e.caller === 'upkeep'), 20000)
  expect(sb.ledger().some((e) => e.terminal !== undefined)).toBe(false)
}, 60000)
