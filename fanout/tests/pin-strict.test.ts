import { test, expect } from 'bun:test'
import { sandbox } from './helpers/sandbox'

const BASE = '2026-11-15T01:00:00Z'
const NO_PAID = 'harness,model,status\nfake2,f1-paid,retired\nfake3,f1-paid-b,retired\n'

function runArgs(sb: ReturnType<typeof sandbox>, extra: string[] = []) {
  return [
    'run',
    '--brief',
    sb.brief('Rename foo in a.txt to bar, nothing else.'),
    '--dir',
    sb.repo,
    '--kind',
    'transcribe',
    '--pin',
    ...extra
  ]
}

function hit(model: string, outcome: string, until: string): Record<string, unknown> {
  return {
    ts: '2026-11-15T00:50:00.000Z',
    event: 'limit_hit',
    harness: 'fake',
    model,
    scope: 'model',
    outcome,
    source: 'stated',
    until
  }
}

test('--pin on a cooling model fails naming it and never starts another', async () => {
  const sb = sandbox().at(BASE)
  sb.catalogPrivate(NO_PAID)
  sb.seed([hit('f1-a', 'quota_exhausted', '2026-11-15T03:00:00.000Z')])
  sb.script({ 'fake/f1-b': ['ok'], 'fake/f1-a': ['ok'] })
  const r = await sb.fanout(runArgs(sb, ['--model', 'fake/f1-a']))
  expect(r.code).toBe(1)
  expect(r.stdout).toContain('FAILED quota_exhausted: fake/f1-a is cooling down')
  expect(r.stdout).toContain('--pin')
  expect(sb.ledger().filter((e) => e.event === 'job_start')).toEqual([])
  expect(sb.ledger().filter((e) => e.event === 'trial')).toEqual([])
  const job = /^FANOUT job=(\w{26}) /m.exec(r.stdout)?.[1] as string
  expect(job).toBeTruthy()
  const w = await sb.fanout(['wait', job])
  expect(w.stderr).not.toContain('unknown job')
  expect(w.code).toBe(1)
}, 30000)

test('--pin on a paid-fallback-prone model never reaches the paid model', async () => {
  // the incident: the pinned model cools down, the top candidate is a paid trial row
  const sb = sandbox().at(BASE)
  sb.catalogPrivate('harness,model,status\nfake,f1-b,retired\nfake2,f1-c,retired\nfake3,f1-paid-b,retired\n')
  sb.seed([hit('f1-a', 'quota_exhausted', '2026-11-15T03:00:00.000Z')])
  sb.script({ 'fake2/f1-paid': ['ok'] })
  const r = await sb.fanout(runArgs(sb, ['--model', 'fake/f1-a', '--kind', 'review']))
  expect(r.code).toBe(1)
  expect(r.stdout).toContain('FAILED quota_exhausted: fake/f1-a')
  expect(sb.ledger().filter((e) => e.event === 'job_start')).toEqual([])
}, 30000)

test('--pin on a model that is not routable for this chunk is refused, not swapped', async () => {
  const sb = sandbox().at(BASE)
  sb.catalogPrivate(NO_PAID)
  // f1-call is per-call with a 6000-byte minimum brief; this brief is tiny
  sb.script({ 'fake/f1-a': ['ok'] })
  const r = await sb.fanout(runArgs(sb, ['--model', 'fake3/f1-call']))
  expect(r.code).toBe(3)
  expect(r.stdout).toContain('REFUSED fake3/f1-call is not eligible')
  expect(sb.ledger().filter((e) => e.event === 'job_start')).toEqual([])
}, 30000)

test('--pin still runs a model that is routable', async () => {
  const sb = sandbox().at(BASE)
  sb.catalogPrivate(NO_PAID)
  sb.script({ 'fake/f1-b': ['ok'] })
  const r = await sb.fanout(runArgs(sb, ['--model', 'fake/f1-b']))
  expect(r.code).toBe(0)
  expect(r.stdout.split('\n')[0]).toMatch(/model=f1-b outcome=ok attempt=1/)
}, 30000)

test('--pin whose model fails does not fall back', async () => {
  const sb = sandbox().at(BASE)
  sb.catalogPrivate(NO_PAID)
  sb.script({ 'fake/f1-b': ['quota_exhausted'] })
  const r = await sb.fanout(runArgs(sb, ['--model', 'fake/f1-b']))
  expect(r.code).toBe(1)
  expect(r.stdout).toContain('FAILED all candidates exhausted. Tried: fake/f1-b (quota_exhausted)')
  expect(sb.ledger().filter((e) => e.event === 'job_start')).toHaveLength(1)
}, 30000)

test('pick and a detached run treat a pinned model on cooldown as the run does', async () => {
  const sb = sandbox().at(BASE)
  sb.catalogPrivate(NO_PAID)
  sb.seed([hit('f1-a', 'quota_exhausted', '2026-11-15T03:00:00.000Z')])
  const args = runArgs(sb, ['--model', 'fake/f1-a'])
  const pick = await sb.fanout(['pick', ...args.slice(1)])
  expect(pick.code).toBe(3)
  expect(pick.stdout).toContain('REFUSED fake/f1-a is cooling down')
  const detached = await sb.fanout([...args, '--detach'])
  const root = /JOB (\S+)/.exec(detached.stdout)?.[1]
  expect(root).toBeDefined()
  const waited = await sb.fanout(['wait', root!])
  expect(waited.stdout).toContain('FAILED quota_exhausted: fake/f1-a is cooling down')
  expect(sb.ledger().filter((e) => e.event === 'job_start')).toEqual([])
}, 30000)
