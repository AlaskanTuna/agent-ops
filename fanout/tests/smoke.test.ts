import { test, expect } from 'bun:test'
import { rmSync } from 'node:fs'
import { join } from 'node:path'
import { sandbox } from './helpers/sandbox'

const BASE = '2026-11-15T01:00:00Z'
const NO_PAID = 'harness,model,status\nfake2,f1-paid,retired\nfake3,f1-paid-b,retired\n'
const HEADER =
  'harness,model,efforts,tier,billing,price_in,price_cached,price_out,price_call,min_brief_bytes,data_class,status,family,aliases,aa_slug,climb,upstream,note\n'

function runArgs(sb: ReturnType<typeof sandbox>, extra: string[] = []) {
  return [
    'run',
    '--brief',
    sb.brief('Rename foo in a.txt to bar, nothing else.'),
    '--dir',
    sb.repo,
    '--kind',
    'transcribe',
    ...extra
  ]
}

function smokeEvents(sb: ReturnType<typeof sandbox>): Record<string, unknown>[] {
  return sb.ledger().filter((e) => e.event === 'smoke')
}

function jobStarts(sb: ReturnType<typeof sandbox>, model?: string): Record<string, unknown>[] {
  return sb.ledger().filter((e) => e.event === 'job_start' && (model === undefined || e.model === model))
}

async function smokeOnly(sb: ReturnType<typeof sandbox>) {
  return sb.fanout(['upkeep', '--only', 'smoke'])
}

test('a passing smoke makes the trial row routable as the last of its tier', async () => {
  const sb = sandbox().at(BASE)
  sb.catalogPrivate(NO_PAID)
  sb.script({ 'fake3/f1-trial': ['smoke_ok'] })
  const u = await smokeOnly(sb)
  expect(u.code).toBe(0)
  const ev = smokeEvents(sb)
  expect(ev).toHaveLength(1)
  expect(ev[0]).toMatchObject({ harness: 'fake3', model: 'f1-trial', result: 'pass' })
  const last = sb.learned('state.jsonl')
  expect(last[last.length - 1]).toMatchObject({ kind: 'smoke', key: 'fake3/f1-trial', result: 'pass' })
  const pick = await sb.fanout(['pick', '--all', '--brief', sb.brief(), '--dir', sb.repo, '--kind', 'transcribe'])
  const cands = pick.stdout.split('\n').filter((l) => l.startsWith('CAND '))
  const tier1 = cands.filter((l) => l.includes('tier=1'))
  const lastTier1 = tier1[tier1.length - 1]
  expect(lastTier1).toContain('fake3/f1-trial')
  expect(lastTier1).toContain('status=trial')
}, 60000)

test('a wrong smoke fails and is not retried for 7 days', async () => {
  const sb = sandbox().at(BASE)
  sb.catalogPrivate(NO_PAID)
  sb.script({ 'fake3/f1-trial': ['smoke_wrong'] })
  await smokeOnly(sb)
  const ev = smokeEvents(sb)
  expect(ev).toHaveLength(1)
  expect(ev[0]).toMatchObject({ result: 'fail' })
  expect(String(ev[0].detail)).toContain('smoke.txt has wrong bytes')
  sb.at('2026-11-18T01:00:00Z')
  await smokeOnly(sb)
  expect(smokeEvents(sb)).toHaveLength(1)
  sb.at('2026-11-23T01:00:00Z')
  await smokeOnly(sb)
  expect(smokeEvents(sb)).toHaveLength(2)
}, 60000)

test('an unavailable model fails the smoke and waits 7 days', async () => {
  const sb = sandbox().at(BASE)
  sb.catalogPrivate(NO_PAID)
  sb.script({ 'fake3/f1-trial': ['model_unavailable'] })
  await smokeOnly(sb)
  const ev = smokeEvents(sb)
  expect(ev).toHaveLength(1)
  expect(ev[0]).toMatchObject({ result: 'fail', detail: 'outcome model_unavailable' })
  sb.at('2026-11-18T01:00:00Z')
  await smokeOnly(sb)
  expect(smokeEvents(sb)).toHaveLength(1)
}, 60000)

test('a limit is skipped and tried again', async () => {
  const sb = sandbox().at(BASE)
  sb.catalogPrivate(NO_PAID)
  sb.script({ 'fake3/f1-trial': ['rate_limited', 'smoke_ok'] })
  await smokeOnly(sb)
  const first = smokeEvents(sb)
  expect(first).toHaveLength(1)
  expect(first[0]).toMatchObject({ result: 'skipped' })
  expect(sb.learned('state.jsonl').some((l) => l.kind === 'smoke')).toBe(false)
  sb.at('2026-11-15T01:16:00Z')
  await smokeOnly(sb)
  const second = smokeEvents(sb)
  expect(second).toHaveLength(2)
  expect(second[1]).toMatchObject({ result: 'pass' })
}, 60000)

test('paid rows are never smoke-tested', async () => {
  const sb = sandbox().at(BASE)
  sb.catalogPrivate('harness,model,status\nfake2,f1-paid,trial\n')
  const u = await smokeOnly(sb)
  expect(u.code).toBe(0)
  expect(jobStarts(sb, 'f1-paid')).toHaveLength(0)
  const step = sb.ledger().find((e) => e.event === 'upkeep' && e.step === 'smoke')
  expect(String(step?.detail)).toContain('1 paid rows promote on first use')
  const s = await sb.fanout(['status', '--brief'])
  // the brief form loads into every agent session: a count there, the names in the full form
  expect(s.stdout).toContain('NEW paid models waiting for first use: 1 (fanout status)')
  expect(s.stdout).not.toContain('fake2/f1-paid')
  const full = await sb.fanout(['status'])
  expect(full.stdout).toContain('NEW (paid, promoted on first use): fake2/f1-paid')
}, 60000)

test('per-call trials wait for first use without a smoke worker', async () => {
  const sb = sandbox().at(BASE)
  sb.catalogPrivate('harness,model,status\nfake3,f1-call,trial\nfake3,f1-trial,retired\n')
  expect((await smokeOnly(sb)).code).toBe(0)
  expect(jobStarts(sb)).toEqual([])
  expect((await sb.fanout(['status'])).stdout).toContain('NEW (paid, promoted on first use): fake3/f1-call')
}, 30000)

for (const key of ['fake2/f1-paid', 'fake3/f1-call']) {
  for (const args of [['run'], ['run', '--pin'], ['pick'], ['run', '--detach']]) {
    test(`--no-paid refuses trial ${key} in ${args.join(' ')}`, async () => {
      const sb = sandbox().at(BASE)
      sb.catalogPrivate('harness,model,status\nfake2,f1-paid,trial\nfake3,f1-call,trial\n')
      const r = await sb.fanout([
        ...args,
        '--brief',
        sb.brief('x'.repeat(6100)),
        '--dir',
        sb.repo,
        '--kind',
        'transcribe',
        '--model',
        key,
        '--no-paid'
      ])
      expect(jobStarts(sb)).toEqual([])
      expect(r.code).toBe(3)
      expect(r.stdout).toContain(`REFUSED ${key} costs money and --no-paid is set`)
    }, 30000)
  }
}

test('a named free trial still respects its cooldown', async () => {
  const sb = sandbox().at(BASE)
  const args = runArgs(sb, ['--model', 'fake3/f1-trial', '--no-paid', '--pin'])
  sb.seed([
    {
      ts: BASE,
      event: 'limit_hit',
      harness: 'fake3',
      model: 'f1-trial',
      scope: 'model',
      outcome: 'rate_limited',
      source: 'backoff',
      until: '2026-11-15T01:15:00Z'
    }
  ])
  const refused = await sb.fanout(args)
  expect(refused.stdout).toContain('REFUSED fake3/f1-trial is cooling down')
  expect(jobStarts(sb)).toEqual([])
  sb.at('2026-11-15T01:16:00Z')
  sb.script({ 'fake3/f1-trial': ['ok'] })
  expect((await sb.fanout(args)).code).toBe(0)
  expect(jobStarts(sb).map((e) => e.model)).toEqual(['f1-trial'])
}, 30000)

test('a trial paid row is the last candidate of its tier', async () => {
  const sb = sandbox().at(BASE)
  sb.catalogPrivate('harness,model,status\nfake2,f1-paid,trial\n')
  const pick = await sb.fanout(['pick', '--all', '--brief', sb.brief(), '--dir', sb.repo, '--kind', 'transcribe'])
  expect(pick.code).toBe(0)
  const cands = pick.stdout.split('\n').filter((l) => l.startsWith('CAND '))
  const num = (m: string): number => cands.findIndex((l) => l.includes(m))
  const paid = num('fake2/f1-paid')
  expect(paid).toBeGreaterThan(-1)
  expect(cands[paid]).toContain('status=trial')
  for (const l of cands) {
    if (!l.includes('tier=1') || l.includes('fake2/f1-paid')) continue
    expect(cands.indexOf(l)).toBeLessThan(paid)
  }
  for (const l of cands) {
    if (!l.includes('tier=2')) continue
    expect(cands.indexOf(l)).toBeGreaterThan(paid)
  }
}, 30000)

test('the first real job promotes a paid trial row', async () => {
  const sb = sandbox().at(BASE)
  sb.catalogPrivate('harness,model,status\nfake2,f1-paid,trial\n')
  sb.script({ 'fake2/f1-paid': ['ok'] })
  const r = await sb.fanout(runArgs(sb, ['--model', 'f1-paid']))
  expect(r.code).toBe(0)
  const lines = sb.learned('state.jsonl')
  expect(lines[lines.length - 1]).toMatchObject({ kind: 'first_use', key: 'fake2/f1-paid', result: 'pass' })
  const pick = await sb.fanout(['pick', '--all', '--brief', sb.brief(), '--dir', sb.repo, '--kind', 'transcribe'])
  const line = pick.stdout.split('\n').find((l) => l.startsWith('CAND ') && l.includes('fake2/f1-paid'))
  expect(line).toContain('status=active')
}, 60000)

test('a failed first use hides the row for 7 days', async () => {
  const sb = sandbox().at(BASE)
  sb.catalogPrivate('harness,model,status\nfake2,f1-paid,trial\n')
  sb.script({ 'fake2/f1-paid': ['ok_no_write'] })
  const r = await sb.fanout(runArgs(sb, ['--model', 'f1-paid']))
  expect(r.code).toBe(1)
  const lines = sb.learned('state.jsonl')
  expect(lines[lines.length - 1]).toMatchObject({ kind: 'first_use', key: 'fake2/f1-paid', result: 'fail' })
  sb.at('2026-11-18T01:00:00Z')
  const p3 = await sb.fanout(['pick', '--all', '--brief', sb.brief(), '--dir', sb.repo, '--kind', 'transcribe'])
  expect(p3.stdout).not.toContain('fake2/f1-paid')
  sb.at('2026-11-23T01:00:00Z')
  const p8 = await sb.fanout(['pick', '--all', '--brief', sb.brief(), '--dir', sb.repo, '--kind', 'transcribe'])
  expect(p8.stdout).toContain('fake2/f1-paid')
}, 60000)

test('a paid trial row takes one job at a time', async () => {
  const sb = sandbox().at(BASE)
  sb.catalogPrivate(
    'harness,model,status\nfake,f1-a,retired\nfake,f1-b,retired\nfake2,f1-c,retired\nfake3,f1-paid-b,retired\nfake3,f1-pub,retired\nfake3,f1-call,retired\nfake2,f1-paid,trial\n'
  )
  sb.script({ 'fake2/f1-paid': ['ok_slow'], 'fake/f2-a': ['ok'] })
  const a = sb.start(runArgs(sb), { env: { FAKE_SLEEP_S: '2' } })
  const b = sb.start(runArgs(sb), { env: { FAKE_SLEEP_S: '2' } })
  const [ra, rb] = await Promise.all([a.done(), b.done()])
  expect(ra.code).toBe(0)
  expect(rb.code).toBe(0)
  expect(jobStarts(sb, 'f1-paid')).toHaveLength(1)
  expect(jobStarts(sb, 'f2-a')).toHaveLength(1)
}, 120000)

test('a smoke-passed free trial row graduates after 5 accepted jobs', async () => {
  const sb = sandbox().at(BASE)
  sb.catalogPrivate(NO_PAID)
  sb.script({ 'fake3/f1-trial': ['smoke_ok'] })
  await smokeOnly(sb)
  for (let i = 0; i < 5; i++) {
    sb.script({ 'fake3/f1-trial': ['ok'] })
    const r = await sb.fanout(runArgs(sb, ['--model', 'f1-trial']))
    expect(r.code).toBe(0)
    const m = /^FANOUT job=(\w{26}) /m.exec(r.stdout)
    expect(m).not.toBeNull()
    const v = await sb.fanout(['verdict', m![1], 'accepted'])
    expect(v.code).toBe(0)
  }
  const pick = await sb.fanout(['pick', '--all', '--brief', sb.brief(), '--dir', sb.repo, '--kind', 'transcribe'])
  const line = pick.stdout.split('\n').find((l) => l.startsWith('CAND ') && l.includes('fake3/f1-trial'))
  expect(line).toContain('status=active')
  const cands = pick.stdout.split('\n').filter((l) => l.startsWith('CAND '))
  const pos = (m: string): number => cands.findIndex((l) => l.includes(m))
  expect(pos('fake/f1-a')).toBeLessThan(pos('fake/f1-b'))
  expect(pos('fake/f1-b')).toBeLessThan(pos('fake2/f1-c'))
  expect(pos('fake2/f1-c')).toBeLessThan(pos('fake3/f1-trial'))
  expect(pick.stdout).not.toContain('billing=paid')
}, 120000)

test('a trial row yields to a free proven row', async () => {
  const sb = sandbox().at(BASE)
  sb.catalogPrivate(NO_PAID)
  sb.script({ 'fake3/f1-trial': ['smoke_ok'] })
  await smokeOnly(sb)
  sb.script({ 'fake/f1-a': ['ok'], 'fake3/f1-trial': ['ok'] })
  const r = await sb.fanout(runArgs(sb))
  expect(r.code).toBe(0)
  expect(r.stdout.split('\n')[0]).toMatch(/model=f1-a outcome=ok attempt=1/)
}, 60000)

test('proof outlives the event window', async () => {
  const sb = sandbox().at(BASE)
  sb.catalogPrivate('harness,model,status\nfake2,f1-paid,trial\n')
  sb.script({ 'fake3/f1-trial': ['smoke_ok'] })
  await smokeOnly(sb)
  sb.script({ 'fake2/f1-paid': ['ok'] })
  await sb.fanout(runArgs(sb, ['--model', 'f1-paid']))
  rmSync(join(sb.home, 'events'), { recursive: true, force: true })
  const pick = await sb.fanout(['pick', '--all', '--brief', sb.brief(), '--dir', sb.repo, '--kind', 'transcribe'])
  expect(pick.stdout).toContain('fake3/f1-trial')
  expect(pick.stdout).toContain('fake2/f1-paid')
}, 120000)

test('status counts', async () => {
  const sb = sandbox().at(BASE)
  sb.catalogPrivate(
    HEADER +
      'fake2,f1-paid,,,,,,,,,,,retired\n' +
      'fake3,f1-paid-b,,,,,,,,,,,retired\n' +
      'fake3,f1-trial2,,1,free,,,,,0,any,trial,f1-trial2\n'
  )
  sb.script({ 'fake3/f1-trial': ['smoke_ok'], 'fake3/f1-trial2': ['smoke_wrong'] })
  await smokeOnly(sb)
  const s = await sb.fanout(['status', '--brief'])
  expect(s.stdout).toContain('SMOKE pass=1 fail=1 pending=0')
}, 60000)

test('naming a trial does not waive the minimum brief size', async () => {
  const sb = sandbox().at(BASE)
  sb.catalogPrivate('harness,model,status\nfake3,f1-call,trial\n')
  const args = runArgs(sb, ['--model', 'fake3/f1-call'])
  const pinned = await sb.fanout([...args, '--pin'])
  expect(pinned.code).toBe(3)
  expect(pinned.stdout).toContain('minimum 6000 bytes')
  expect(jobStarts(sb)).toEqual([])
  // Without --pin the name is a starting point, and pick shows where a run goes.
  const pick = await sb.fanout(['pick', ...args.slice(1)])
  expect(pick.stderr).toContain('fake3/f1-call is not eligible for this brief (minimum 6000 bytes)')
  expect(pick.stdout).toMatch(/^PICK harness=fake model=f1-a/)
  sb.script({ 'fake/f1-a': ['ok'] })
  const run = await sb.fanout(args)
  expect(run.stdout).toContain('FALLBACK fake3/f1-call not started')
  expect(jobStarts(sb).map((e) => e.model)).toEqual(['f1-a'])
})

test('a trial that needs a longer brief than the daily test is left alone', async () => {
  const sb = sandbox().at(BASE)
  sb.catalog(HEADER + 'fake,f1-big,medium|low,1,free,,,,,60000,any,trial,f1-big,,,,,\n')
  expect((await smokeOnly(sb)).code).toBe(0)
  expect(smokeEvents(sb)).toEqual([])
}, 30000)
