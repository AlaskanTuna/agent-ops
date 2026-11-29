import { test, expect } from 'bun:test'
import { sandbox } from './helpers/sandbox'

const HEADER =
  'harness,model,efforts,tier,billing,price_in,price_cached,price_out,price_call,min_brief_bytes,data_class,status,family,aliases,aa_slug,climb,upstream,note\n'

// $1 per million input tokens, nothing else: a job with N million input tokens costs $N.
function catalog(efforts: string, harness = 'fake2'): string {
  return `${HEADER}${harness},f1-paid,${efforts},1,paid,1.00,0,0,,0,any,active,fam-paid,,,,,\n`
}

type Sandbox = ReturnType<typeof sandbox>

async function quote(sb: Sandbox, efforts: string, harness = 'fake2'): Promise<string> {
  sb.catalog(catalog(efforts, harness))
  const r = await sb.fanout(['pick', '--brief', sb.brief(), '--dir', sb.repo, '--kind', 'transcribe'])
  const m = /^PAID \S+ ESTIMATE (\$[0-9.]+ \(.*\))$/m.exec(r.stdout)
  expect(m).not.toBeNull()
  return m?.[1] ?? ''
}

/** One accepted ok job per dollar amount, run at `effort`. */
function seedJobs(sb: Sandbox, effort: string, dollars: number[], harness = 'fake2'): void {
  const events: Record<string, unknown>[] = []
  dollars.forEach((usd, i) => {
    const job = `J${effort}${harness}${i}${dollars.length}`
    const ts = (s: number) => `2026-11-1${i % 5}T0${s}:00:00.000Z`
    events.push(
      { ts: ts(1), event: 'job_start', job, harness, model: 'f1-paid', effort, kind: 'transcribe', billing: 'paid' },
      {
        ts: ts(2),
        event: 'job_end',
        job,
        harness,
        model: 'f1-paid',
        outcome: 'ok',
        tokens_in: usd * 1e6,
        tokens_out: 0
      },
      { ts: ts(3), event: 'verdict', job, accepted: true }
    )
  })
  sb.seed(events)
}

test('prior is scaled by effort: xhigh quotes 15x medium, low is medium', async () => {
  const sb = sandbox().at('2026-11-15T01:00:00Z')
  expect(await quote(sb, 'medium')).toBe('$0.10 (prior; fewer than 5 samples)')
  expect(await quote(sb, 'high')).toBe('$0.30 (prior; fewer than 5 samples)')
  expect(await quote(sb, 'xhigh')).toBe('$1.50 (prior; fewer than 5 samples)')
  expect(await quote(sb, 'low')).toBe('$0.10 (prior; fewer than 5 samples)')
}, 60000)

test('Muse (meta) rows follow their own effort curve, not the Claude one', async () => {
  const sb = sandbox().at('2026-11-15T01:00:00Z')
  expect(await quote(sb, 'xhigh', 'meta')).toBe('$0.10 (prior; fewer than 5 samples)')
  expect(await quote(sb, 'high', 'meta')).toBe('$0.14 (prior; fewer than 5 samples)')
}, 60000)

test('history at the same effort quotes the p75, not the median', async () => {
  const sb = sandbox().at('2026-11-20T01:00:00Z')
  seedJobs(sb, 'high', [1, 2, 3, 4, 10])
  // p75 of 1,2,3,4,10 is 4; the median would be 3
  expect(await quote(sb, 'high')).toBe('$4.00 (history; 5 samples)')
}, 60000)

test('history at another effort is normalised to medium and scaled', async () => {
  const sb = sandbox().at('2026-11-20T01:00:00Z')
  seedJobs(sb, 'high', [3, 3, 3, 3, 3])
  // $3 at high is $1 at medium, so xhigh is $15 and medium is $1
  expect(await quote(sb, 'xhigh')).toBe('$15.00 (history scaled to effort xhigh; 5 samples)')
  expect(await quote(sb, 'medium')).toBe('$1.00 (history scaled to effort medium; 5 samples)')
}, 60000)

test('four samples are too few: the scaled prior stands', async () => {
  const sb = sandbox().at('2026-11-20T01:00:00Z')
  seedJobs(sb, 'high', [3, 3, 3, 3])
  expect(await quote(sb, 'high')).toBe('$0.30 (prior; fewer than 5 samples)')
}, 60000)

test('same-effort history wins over scaled history from other efforts', async () => {
  const sb = sandbox().at('2026-11-20T01:00:00Z')
  seedJobs(sb, 'high', [3, 3, 3, 3, 3])
  seedJobs(sb, 'xhigh', [20, 20, 20, 20, 20])
  expect(await quote(sb, 'xhigh')).toBe('$20.00 (history; 5 samples)')
}, 60000)
