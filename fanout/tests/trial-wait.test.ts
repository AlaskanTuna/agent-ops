import { test, expect } from 'bun:test'
import { existsSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { sandbox, waitFor } from './helpers/sandbox'

const BASE = '2026-11-15T01:00:00Z'
const NO_PAID = 'harness,model,status\nfake2,f1-paid,retired\nfake3,f1-paid-b,retired\n'

// A smoke-passed free trial row: routable, but one concurrent job at a time.
function trialSandbox() {
  const sb = sandbox().at(BASE)
  sb.catalogPrivate(NO_PAID)
  sb.seedLearned('state.jsonl', [{ ts: BASE, kind: 'smoke', key: 'fake3/f1-trial', result: 'pass' }])
  return sb
}

function pinned(sb: ReturnType<typeof sandbox>, extra: string[] = []) {
  return [
    'run',
    '--brief',
    sb.brief('Rename foo in a.txt to bar, nothing else.'),
    '--dir',
    sb.repo,
    '--kind',
    'transcribe',
    '--model',
    'fake3/f1-trial',
    '--pin',
    ...extra
  ]
}

test('a second pinned run on a trial row waits for the slot instead of failing', async () => {
  const sb = trialSandbox()
  sb.script({ 'fake3/f1-trial': ['ok_slow', 'ok'] })
  const first = sb.start(pinned(sb), { env: { FAKE_SLEEP_S: '2' } })
  await waitFor(() => sb.ledger().filter((e) => e.event === 'job_start').length === 1)
  const second = await sb.fanout(pinned(sb))
  const one = await first.done()
  expect(one.code).toBe(0)
  expect(second.code).toBe(0)
  expect(second.stdout).toContain('NOTE waiting for trial slot on fake3/f1-trial (one job at a time until proven)')
  expect(second.stdout.split('\n')[0]).toMatch(/harness=fake3 model=f1-trial outcome=ok attempt=1/)
  const starts = sb.ledger().filter((e) => e.event === 'job_start')
  expect(starts).toHaveLength(2)
  expect(starts.every((s) => s.model === 'f1-trial')).toBe(true)
  const runDir = join(sb.home, 'run')
  const locks = existsSync(runDir) ? readdirSync(runDir).filter((f) => f.startsWith('trial-')) : []
  expect(locks).toEqual([])
}, 60000)

test('a slot held past the timeout fails naming the model, and the chain is registered', async () => {
  const sb = trialSandbox()
  sb.script({ 'fake3/f1-trial': ['ok_slow', 'ok'] })
  const first = sb.start(pinned(sb), { env: { FAKE_SLEEP_S: '8' } })
  await waitFor(() => sb.ledger().filter((e) => e.event === 'job_start').length === 1)
  const second = await sb.fanout(pinned(sb, ['--timeout', '2']))
  expect(second.code).toBe(1)
  expect(second.stdout).toContain('FAILED fake3/f1-trial is busy')
  expect(second.stdout).toContain('one job at a time until proven')
  const job = /^FANOUT job=(\w{26}) /m.exec(second.stdout)?.[1] as string
  expect(job).toBeTruthy()
  const waited = await sb.fanout(['wait', job])
  expect(waited.code).toBe(1)
  expect(waited.stderr).not.toContain('unknown job')
  expect(waited.stdout).toContain('is busy')
  const inc = await sb.fanout(['incident', 'add', '--job', job, '--title', 't', '--what', 'w'])
  expect(inc.stderr).not.toContain('unknown job')
  expect(inc.code).toBe(0)
  await first.done()
}, 60000)

test('three back-to-back detached pinned runs all run, one at a time', async () => {
  const sb = trialSandbox()
  sb.script({ 'fake3/f1-trial': ['ok_slow', 'ok', 'ok'] })
  const ids: string[] = []
  for (let i = 0; i < 3; i++) {
    const d = await sb.fanout(pinned(sb, ['--detach']), { env: { FAKE_SLEEP_S: '1' } })
    expect(d.code).toBe(0)
    ids.push(d.stdout.trim().split('\n')[0].slice(4))
  }
  for (const id of ids) {
    const w = await sb.fanout(['wait', id], { env: { FANOUT_WAIT_MAX_S: '50' } })
    expect(w.stderr).not.toContain('unknown job')
    expect(w.code).toBe(0)
    expect(w.stdout.split('\n')[0]).toMatch(/model=f1-trial outcome=ok attempt=1/)
  }
  expect(sb.ledger().filter((e) => e.event === 'job_start')).toHaveLength(3)
}, 120000)

test('a chain that ends with no attempt is still found by wait and incident add', async () => {
  const sb = sandbox().at(BASE)
  sb.catalogPrivate('harness,model,status\nfake2,*,retired\nfake3,*,retired\n')
  // the only harness left fails its preflight, so the chain ends before any job starts
  const r = await sb.fanout(['run', '--brief', sb.brief(), '--dir', sb.repo, '--kind', 'transcribe'], {
    env: { FAKE_MISSING: 'fake' }
  })
  expect(r.code).toBe(1)
  expect(r.stdout).toContain('FAILED all candidates exhausted')
  const job = /^FANOUT job=(\w{26}) /m.exec(r.stdout)?.[1] as string
  expect(job).toBeTruthy()
  expect(sb.ledger().filter((e) => e.event === 'job_start')).toHaveLength(0)
  const w = await sb.fanout(['wait', job])
  expect(w.stderr).not.toContain('unknown job')
  expect(w.code).toBe(1)
  expect(w.stdout).toContain('FAILED all candidates exhausted')
  const inc = await sb.fanout(['incident', 'add', '--job', job, '--title', 't', '--what', 'w'])
  expect(inc.stderr).not.toContain('unknown job')
  expect(inc.code).toBe(0)
}, 30000)

test('a limit recorded while waiting for a trial slot prevents the next start', async () => {
  const sb = trialSandbox()
  sb.script({ 'fake3/f1-trial': ['ok_slow', 'ok'] })
  const first = sb.start(pinned(sb), { env: { FAKE_SLEEP_S: '2' } })
  await waitFor(() => sb.ledger().some((e) => e.event === 'job_start'))
  const second = sb.start(pinned(sb))
  await waitFor(() => readdirSync(join(sb.home, 'run')).filter((f) => f.endsWith('.lease')).length === 2)
  sb.seed([
    {
      ts: BASE,
      event: 'limit_hit',
      harness: 'fake3',
      model: '*',
      scope: 'account',
      outcome: 'credits_exhausted',
      source: 'backoff',
      until: '2026-11-15T03:00:00Z'
    }
  ])
  expect((await first.done()).code).toBe(0)
  const result = await second.done()
  expect(result.stdout).toContain('fake3/f1-trial not started (cooling down')
  expect(sb.ledger().filter((e) => e.event === 'job_start')).toHaveLength(1)
}, 30000)

test('a trial model that was busy is asked again when nothing else can run', async () => {
  const sb = trialSandbox()
  sb.catalogPrivate('harness,model,status\n')
  sb.catalog(
    'harness,model,efforts,tier,billing,price_in,price_cached,price_out,price_call,min_brief_bytes,data_class,status,family,aliases,upstream,climb,as_of,notes\n' +
      'fake3,f1-trial,,1,free,,,,,0,any,trial,f1-trial,,,,,\nfake2,f1-c,,1,subscription,,,,,0,any,active,f1-c,,,,,\n'
  )
  sb.script({ 'fake3/f1-trial': ['ok_slow', 'ok'], 'fake2/f1-c': ['credits_exhausted'] })
  const first = sb.start(pinned(sb), { env: { FAKE_SLEEP_S: '3' } })
  await waitFor(() => sb.ledger().some((e) => e.event === 'job_start'))
  const args = pinned(sb).filter((a) => a !== '--pin')
  const second = await sb.fanout([...args, '--no-paid'])
  expect((await first.done()).code).toBe(0)
  expect(second.stdout).not.toContain('exhausted. Tried')
  expect(second.code).toBe(0)
  const starts = sb.ledger().filter((e) => e.event === 'job_start')
  expect(starts.at(-1)?.model).toBe('f1-trial')
}, 60000)
