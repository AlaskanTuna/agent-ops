import { test, expect } from 'bun:test'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { sandbox } from './helpers/sandbox'

const NO_PAID = 'harness,model,status\nfake2,f1-paid,retired\nfake3,f1-paid-b,retired\n'
const PAID_PICK = 'harness,model,status\nfake,*,retired\nfake2,f1-c,retired\nfake3,f1-paid-b,retired\n'
const CALL_PICK = 'harness,model,status\nfake,*,retired\nfake2,*,retired\nfake3,f1-paid-b,retired\n'
const BRIEF = 'Rename foo in a.txt to bar, nothing else.'
const NUDGE = 'A previous attempt at this task ended without changing any file.'

function runArgs(sb: ReturnType<typeof sandbox>, extra: string[] = [], kind = 'transcribe') {
  return ['run', '--brief', sb.brief(BRIEF), '--dir', sb.repo, '--kind', kind, ...extra]
}

function briefsSeen(path: string): string[] {
  return readFileSync(path, 'utf8').split('--- brief ---\n').slice(1)
}

test('no_effect is retried once on the same model with a nudge', async () => {
  const sb = sandbox().at('2026-11-15T01:00:00Z')
  sb.catalogPrivate(NO_PAID)
  sb.script({ 'fake/f1-a': ['no_write_save_brief', 'ok_save_brief'] })
  const seen = join(sb.home, 'briefs.txt')
  const r = await sb.fanout(runArgs(sb), { env: { FAKE_OUT: seen } })
  expect(r.code).toBe(0)
  expect(r.stdout.split('\n')[0]).toMatch(/model=f1-a outcome=ok attempt=2/)
  expect(r.stdout).toContain('RETRY fake/f1-a no_effect; retried once on the same model')
  expect(r.stdout).toContain('NOTE fake/f1-a changed no file; retrying once with a nudge')
  expect(r.stdout).not.toContain('FAILED')
  expect(r.stdout).not.toContain('FALLBACK')
  const starts = sb.ledger().filter((e) => e.event === 'job_start')
  expect(starts).toHaveLength(2)
  expect(starts[1]).toMatchObject({ reason: 'retry', from_job: starts[0].job, model: 'f1-a' })
  expect(starts[1].brief_sha).toBe(starts[0].brief_sha)
  // The first attempt still counts as no_effect in the ledger.
  const ends = sb.ledger().filter((e) => e.event === 'job_end')
  expect(ends.map((e) => e.outcome)).toEqual(['no_effect', 'ok'])
  const [first, second] = briefsSeen(seen)
  expect(first).not.toContain(NUDGE)
  expect(second.startsWith(NUDGE)).toBe(true)
  expect(second).toContain(BRIEF)
  expect(second).toContain('NO_CHANGE_NEEDED: <reason>')
  // The nudged brief is a temporary file.
  expect(readdirSync(join(sb.home, 'logs')).filter((f) => f.endsWith('.nudge-brief'))).toEqual([])
}, 30000)

test('a nudged retry that still changes nothing ends FAILED no_effect after two attempts', async () => {
  const sb = sandbox().at('2026-11-15T01:00:00Z')
  sb.catalogPrivate(NO_PAID)
  sb.script({ 'fake/f1-a': ['ok_no_write'] })
  const r = await sb.fanout(runArgs(sb))
  expect(r.code).toBe(1)
  expect(r.stdout.split('\n')[0]).toMatch(/outcome=no_effect attempt=2/)
  expect(r.stdout).toMatch(/^FAILED no_effect: the worker exited 0 but changed no file\./m)
  expect(sb.ledger().filter((e) => e.event === 'job_start')).toHaveLength(2)
  expect(r.stdout).not.toContain('worker says no change is needed')
}, 30000)

test('NO_CHANGE_NEEDED ends as a note, kept as no_effect in the ledger', async () => {
  const sb = sandbox().at('2026-11-15T01:00:00Z')
  sb.catalogPrivate(NO_PAID)
  sb.script({ 'fake/f1-a': ['ok_no_write', 'no_change_needed'] })
  const r = await sb.fanout(runArgs(sb))
  expect(r.code).toBe(0)
  expect(r.stdout.split('\n')[0]).toMatch(/outcome=no_effect attempt=2/)
  expect(r.stdout).toContain('NOTE worker says no change is needed: a.txt already says bar.')
  expect(r.stdout).not.toContain('FAILED')
  const ends = sb.ledger().filter((e) => e.event === 'job_end')
  expect(ends.map((e) => e.outcome)).toEqual(['no_effect', 'no_effect'])
  expect(ends[1]).toMatchObject({ detail: 'no_change_needed: a.txt already says bar' })
  // A rebuilt block (wait) says the same and exits 0.
  const root = String(ends[0].root)
  const waited = await sb.fanout(['wait', root])
  expect(waited.code).toBe(0)
  expect(waited.stdout).toContain('NOTE worker says no change is needed: a.txt already says bar.')
  expect(waited.stdout).not.toContain('FAILED')
  expect(waited.stdout.match(/worker says no change is needed/g)).toHaveLength(1)
}, 30000)

test('NO_CHANGE_NEEDED on the first attempt is not trusted: the worker was never told it may say it', async () => {
  const sb = sandbox().at('2026-11-15T01:00:00Z')
  sb.catalogPrivate(NO_PAID)
  sb.script({ 'fake/f1-a': ['no_change_needed', 'ok'] })
  const r = await sb.fanout(runArgs(sb))
  expect(r.code).toBe(0)
  expect(r.stdout.split('\n')[0]).toMatch(/outcome=ok attempt=2/)
  expect(r.stdout).toContain('RETRY fake/f1-a no_effect')
}, 30000)

test('--no-nudge keeps the old single attempt', async () => {
  const sb = sandbox().at('2026-11-15T01:00:00Z')
  sb.catalogPrivate(NO_PAID)
  sb.script({ 'fake/f1-a': ['ok_no_write', 'ok'] })
  const r = await sb.fanout(runArgs(sb, ['--no-nudge']))
  expect(r.code).toBe(1)
  expect(r.stdout.split('\n')[0]).toMatch(/outcome=no_effect attempt=1/)
  expect(r.stdout).toMatch(/^FAILED no_effect:/m)
  expect(r.stdout).not.toContain('RETRY')
  expect(sb.ledger().filter((e) => e.event === 'job_start')).toHaveLength(1)
}, 30000)

test('--max-attempts 1 leaves no room for the nudged retry', async () => {
  const sb = sandbox().at('2026-11-15T01:00:00Z')
  sb.catalogPrivate(NO_PAID)
  sb.script({ 'fake/f1-a': ['ok_no_write', 'ok'] })
  const r = await sb.fanout(runArgs(sb, ['--max-attempts', '1']))
  expect(r.code).toBe(1)
  expect(r.stdout).toMatch(/^FAILED no_effect:/m)
  expect(sb.ledger().filter((e) => e.event === 'job_start')).toHaveLength(1)
}, 30000)

test('a read-only kind is never nudged', async () => {
  const sb = sandbox().at('2026-11-15T01:00:00Z')
  sb.catalogPrivate(NO_PAID)
  sb.script({ 'fake/f1-a': ['ok_no_write', 'ok'] })
  const r = await sb.fanout(runArgs(sb, [], 'inventory'))
  expect(r.code).toBe(0)
  expect(r.stdout.split('\n')[0]).toMatch(/outcome=ok attempt=1/)
  expect(sb.ledger().filter((e) => e.event === 'job_start')).toHaveLength(1)
}, 30000)

test('--pin still gets the nudged retry on the pinned model', async () => {
  const sb = sandbox().at('2026-11-15T01:00:00Z')
  sb.catalogPrivate(NO_PAID)
  sb.script({ 'fake/f1-a': ['ok_no_write', 'ok'] })
  const r = await sb.fanout(runArgs(sb, ['--model', 'fake/f1-a', '--pin']))
  expect(r.code).toBe(0)
  expect(r.stdout.split('\n')[0]).toMatch(/model=f1-a outcome=ok attempt=2/)
}, 30000)

test('a per-call row is never nudged', async () => {
  const sb = sandbox().at('2026-11-15T01:00:00Z')
  sb.catalogPrivate(CALL_PICK)
  sb.script({ 'fake3/f1-call': ['ok_no_write', 'ok'] })
  sb.env.FAKE_PROXY_BACKED = 'fake3'
  sb.env.FAKE_CALLS = '6'
  const r = await sb.fanout(['run', '--brief', sb.brief(BRIEF, 7000), '--dir', sb.repo, '--kind', 'transcribe'])
  expect(r.code).toBe(1)
  expect(r.stdout).toMatch(/^FAILED no_effect:/m)
  expect(sb.ledger().filter((e) => e.event === 'job_start')).toHaveLength(1)
}, 30000)

test('a paid nudged retry reports an estimate and a COST line for each attempt', async () => {
  const sb = sandbox().at('2026-11-15T01:00:00Z')
  sb.catalogPrivate(PAID_PICK)
  sb.script({ 'fake2/f1-paid': ['ok_no_write', 'ok'] })
  const r = await sb.fanout(runArgs(sb))
  expect(r.code).toBe(0)
  expect(r.stderr.match(/ESTIMATE paid API \(fake2\/f1-paid\)/g)).toHaveLength(2)
  expect(r.stdout.match(/^COST paid API \(fake2\/f1-paid\)/gm)).toHaveLength(2)
  expect(r.stdout).toContain('RETRY fake2/f1-paid no_effect; retried once on the same model')
  const starts = sb.ledger().filter((e) => e.event === 'job_start')
  expect(starts.every((s) => typeof s.cost_est_usd === 'number')).toBe(true)
  expect(existsSync(join(sb.home, 'logs'))).toBe(true)
}, 30000)
