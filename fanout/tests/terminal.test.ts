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
      CLAUDE_CODE_SESSION_ID: 'sess-1'
    }
  })
  expect(r.code).toBe(0)
  const text = readFileSync(outFile, 'utf8')
  expect(text).toMatch(/^CLAUDE_CODE_SESSION_ID=sess-1$/m)
  expect(text).not.toMatch(/^HC_/m)
}, 60000)
