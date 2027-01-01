import { agentOf } from './accounts'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { type Adapter, type Usage } from './adapters/types'
import { type CatalogRow, kindInfo, loadCatalog } from './catalog'
import { LEDGER_WINDOW_MS, nowMs } from './clock'
import { readEvents, type FanoutEvent } from './events'
import { runDir } from './paths'

export type EstimateBasis = 'prior' | 'history' | 'history_scaled' | 'per_call'

export interface Estimate {
  usd?: number
  mc?: number
  calls?: number
  basis: EstimateBasis
  samples: number
}

/**
 * Cost of a paid job relative to the same job at `medium` effort, measured on
 * the ledger (paid jobs since 2026-11-15, same model and kind, cost_usd).
 * Only pairs inside one model+kind say anything about effort:
 *   claude-haiku-5-5 edit: high $0.282 vs medium $0.074 (n 27 vs 2)  = 3.8x
 *   claude-opus-5-5 inventory: high $0.169 vs medium $0.154 (n 1 vs 1) = 1.1x
 *   omp fixed-effects fit (log cost ~ model+kind + effort):  high 2.8x
 *   claude-opus-5-5 inventory: xhigh median $2.71 (n 11), 5.4M tokens vs
 *     about 0.02M at medium/high, i.e. 18x medium, 16x high
 *   omp fixed-effects fit: xhigh 30x (one model, wide error)
 * Chosen: high 3x (inside the 1.1x to 3.8x pairs, near the 2.8x fit) and
 * xhigh 15x (observed 16x to 18x, the fit says 30x). The xhigh figure rests
 * on one model. `low` has no paid samples, so it is treated as medium (never below it);
 * max has none either and is set a little above xhigh. Muse (harness meta) does not
 * follow this curve, so it has its own row: muse-spark edit xhigh median
 * $0.036 (n 174) vs high $0.052 (n 27), test 0.016 vs 0.041, implementation
 * 0.050 vs 0.047. High cost about 1.4x xhigh, and medium has no samples.
 * Unknown or empty effort counts as medium. A walk-forward backtest of
 * these numbers is in the commit message.
 */
export const EFFORT_MULTIPLIER: Record<string, number> = { low: 1, medium: 1, high: 3, xhigh: 15, max: 18 }
const EFFORT_MULTIPLIER_BY_HARNESS: Record<string, Record<string, number>> = {
  meta: { low: 1, medium: 1, high: 1.4, xhigh: 1, max: 1 }
}
const MIN_SAMPLES = 5
const HISTORY_QUANTILE = 0.75

export function effortMultiplier(row: CatalogRow, effort: string | undefined): number {
  return (EFFORT_MULTIPLIER_BY_HARNESS[agentOf(row.harness)] ?? EFFORT_MULTIPLIER)[effort ?? ''] ?? 1
}

export interface HistorySample {
  effort: string
  tokensIn: number
  tokensCached: number
  tokensOut: number
}

export interface EstimateOptions {
  maxTurns?: number
  effort?: string
}

/** Linear-interpolated quantile, q in [0, 1]. */
export function quantile(values: number[], q: number): number {
  const sorted = [...values].sort((a, b) => a - b)
  const pos = (sorted.length - 1) * q
  const lo = Math.floor(pos)
  const hi = Math.ceil(pos)
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo)
}

function costOf(row: CatalogRow, tin: number, tcached: number, tout: number): number {
  return (tin * (row.priceIn ?? 0) + tcached * (row.priceCached ?? 0) + tout * (row.priceOut ?? 0)) / 1e6
}

/**
 * Paid estimate in order of trust: p75 of history at the same effort, p75 of
 * effort-normalised history at any effort scaled to this effort, then the
 * kind prior scaled by the effort multiplier. A history tier needs 5 samples.
 */
export function estimateFromSamples(
  row: CatalogRow,
  prior: [number, number, number],
  effort: string | undefined,
  samples: HistorySample[]
): Estimate {
  const usd = (s: HistorySample) => costOf(row, s.tokensIn, s.tokensCached, s.tokensOut)
  const mult = effortMultiplier(row, effort)
  const same = samples.filter((s) => s.effort === (effort ?? ''))
  if (same.length >= MIN_SAMPLES) {
    return { usd: quantile(same.map(usd), HISTORY_QUANTILE), basis: 'history', samples: same.length }
  }
  if (samples.length >= MIN_SAMPLES) {
    const medium = samples.map((s) => usd(s) / effortMultiplier(row, s.effort))
    return { usd: quantile(medium, HISTORY_QUANTILE) * mult, basis: 'history_scaled', samples: samples.length }
  }
  return { usd: costOf(row, ...prior) * mult, basis: 'prior', samples: 0 }
}

export function estimate(row: CatalogRow, kind: string, o?: EstimateOptions): Estimate | undefined {
  if (row.billing === 'paid') {
    const prior = kindInfo(kind).prior ?? [300000, 600000, 30000]
    return estimateFromSamples(row, prior, o?.effort, historySamples(row, kind))
  }
  if (row.billing === 'per_call') {
    const calls = o?.maxTurns ?? 8
    return { mc: calls * (row.priceCall ?? 0), calls, basis: 'per_call', samples: 0 }
  }
  return undefined
}

/**
 * Tokens of `ok` job_ends with an accepted verdict for the same kind and
 * model family, with the effort each job ran at. The last verdict per job
 * counts.
 */
export function collectSamples(
  events: FanoutEvent[],
  families: Map<string, string>,
  row: CatalogRow,
  kind: string
): HistorySample[] {
  const starts = new Map<string, { kind: string; effort: string }>()
  for (const e of events) {
    if (e.event === 'job_start' && typeof e.job === 'string' && typeof e.kind === 'string') {
      starts.set(e.job, { kind: e.kind, effort: typeof e.effort === 'string' ? e.effort : '' })
    }
  }
  const verdicts = new Map<string, boolean>()
  for (const e of events) {
    if (e.event === 'verdict' && typeof e.job === 'string' && typeof e.accepted === 'boolean') {
      verdicts.set(e.job, e.accepted)
    }
  }
  const out: HistorySample[] = []
  for (const e of events) {
    if (e.event !== 'job_end' || e.outcome !== 'ok') continue
    if (typeof e.job !== 'string' || verdicts.get(e.job) !== true) continue
    const start = starts.get(e.job)
    if (start?.kind !== kind) continue
    if (families.get(`${String(e.harness)}/${String(e.model)}`) !== row.family) continue
    if (typeof e.tokens_in !== 'number' || typeof e.tokens_out !== 'number') continue
    out.push({
      effort: start.effort,
      tokensIn: e.tokens_in,
      tokensCached: typeof e.tokens_cached === 'number' ? e.tokens_cached : 0,
      tokensOut: e.tokens_out
    })
  }
  return out
}

function historySamples(row: CatalogRow, kind: string): HistorySample[] {
  let families: Map<string, string>
  try {
    families = new Map(loadCatalog().rows.map((r) => [`${r.harness}/${r.model}`, r.family]))
  } catch {
    return []
  }
  if (families.get(`${row.harness}/${row.model}`) !== row.family) return []
  return collectSamples(readEvents(nowMs() - LEDGER_WINDOW_MS), families, row, kind)
}

export function paidCostUsd(usage: Usage, row: CatalogRow): number {
  return (
    (usage.tokensIn * (row.priceIn ?? 0) +
      usage.tokensCached * (row.priceCached ?? 0) +
      usage.tokensOut * (row.priceOut ?? 0)) /
    1e6
  )
}

export function formatUsd(n: number): string {
  if (n >= 0.01) return `$${n.toFixed(2)}`
  return `$${n.toFixed(4)}`
}

export interface CostLine {
  harness: string
  model: string
  billing: 'paid' | 'per_call'
  estUsd?: number
  estMc?: number
  estCalls?: number
  rate?: number
  actualUsd?: number
  actualMc?: number
  actualCalls?: number
  measured: boolean
  basis: string
}

export interface AttemptCost {
  fields: Record<string, unknown>
  line: CostLine | undefined
}

function paidLine(row: CatalogRow, est: Estimate | undefined, usage: Usage | undefined, basis: string): AttemptCost {
  const base: CostLine = {
    harness: row.harness,
    model: row.model,
    billing: 'paid',
    ...(est?.usd !== undefined ? { estUsd: est.usd } : {}),
    measured: false,
    basis
  }
  if (!usage) return { fields: { cost_source: 'unknown' }, line: { ...base } }
  if (typeof usage.costUsd === 'number' && Number.isFinite(usage.costUsd)) {
    const usd = usage.costUsd
    return { fields: { cost_usd: usd, cost_source: 'reported' }, line: { ...base, actualUsd: usd, measured: true } }
  }
  // OMP cache writes have a separate rate that the catalog cannot reconstruct.
  if (agentOf(row.harness) === 'omp') return { fields: { cost_source: 'unknown' }, line: base }
  const usd = paidCostUsd(usage, row)
  return { fields: { cost_usd: usd, cost_source: 'computed' }, line: { ...base, actualUsd: usd, measured: true } }
}

export function billableCost(
  row: CatalogRow,
  est: Estimate | undefined,
  usage: Usage | undefined,
  basis: string
): AttemptCost {
  if (row.billing === 'per_call') {
    const base: CostLine = {
      harness: row.harness,
      model: row.model,
      billing: 'per_call',
      ...(est?.mc !== undefined ? { estMc: est.mc, estCalls: est.calls, rate: row.priceCall } : {}),
      measured: false,
      basis: 'counted from proxy log'
    }
    return { fields: { cost_source: 'unknown' }, line: { ...base } }
  }
  return paidLine(row, est, usage, basis)
}

export async function billableCostAsync(
  row: CatalogRow,
  est: Estimate | undefined,
  usage: Usage | undefined,
  startMs: number,
  endMs: number,
  root: string,
  adapter: Adapter,
  isProxyBacked: (harness: string, agent?: unknown) => boolean
): Promise<AttemptCost> {
  if (row.billing !== 'per_call') return paidLine(row, est, usage, 'computed from tokens')
  const base: CostLine = {
    harness: row.harness,
    model: row.model,
    billing: 'per_call',
    ...(est?.mc !== undefined ? { estMc: est.mc, estCalls: est.calls, rate: row.priceCall } : {}),
    measured: false,
    basis: 'counted from proxy log'
  }
  try {
    const overlapped = isOverlapped(startMs, endMs, root, isProxyBacked)
    const measured = overlapped
      ? ('unmeasured' as const)
      : await adapter.measure?.({ startMs, endMs, route: `${row.harness}/${row.model}`, overlapped })
    if (typeof measured === 'object' && measured !== null) {
      const mc = measured.calls * (row.priceCall ?? 0)
      return {
        fields: { cost_mc: mc, calls: measured.calls, cost_source: 'computed' },
        line: { ...base, actualMc: mc, actualCalls: measured.calls, measured: true }
      }
    }
  } catch {
    // measurement failures leave the actual unmeasured
  }
  return { fields: { cost_source: 'unknown' }, line: { ...base } }
}

export function estimateLine(row: CatalogRow, est: Estimate): string {
  const key = `${row.harness}/${row.model}`
  if (est.usd !== undefined) return `ESTIMATE paid API (${key}): ${formatUsd(est.usd)}`
  return `ESTIMATE per-call (${key}): ${est.mc} MC (${est.calls} turns x ${row.priceCall} MC, upper-bound guess)`
}

/**
 * A per-call attempt counts as overlapped when another job on a proxy-backed
 * harness had a lease or a job window that intersects it. Attribution from a
 * shared proxy log is not possible then, so the actual stays unmeasured.
 */
export function isOverlapped(
  startMs: number,
  endMs: number,
  root: string,
  isProxyBacked: (harness: string, agent?: unknown) => boolean
): boolean {
  try {
    for (const f of readdirSync(runDir())) {
      if (!f.endsWith('.lease') || f.slice(0, -'.lease'.length) === root) continue
      try {
        const data = JSON.parse(readFileSync(join(runDir(), f), 'utf8')) as {
          agent?: unknown
          harness?: unknown
          started?: unknown
        }
        if (typeof data.harness !== 'string' || !isProxyBacked(data.harness, data.agent)) continue
        const started = Date.parse(String(data.started))
        if (Number.isNaN(started) || started <= endMs) return true
      } catch {
        // unreadable leases never block a run
      }
    }
  } catch {
    // missing run dir means no overlap
  }
  const windows = new Map<string, { harness: string; agent?: unknown; start: number; end: number }>()
  for (const e of readEvents(startMs - LEDGER_WINDOW_MS)) {
    if (e.root !== undefined && e.root !== root) {
      const key = String(e.root)
      const ts = Date.parse(String(e.ts))
      if (Number.isNaN(ts)) continue
      if (e.event === 'job_start' && typeof e.harness === 'string') {
        const w = windows.get(key)
        if (!w || ts < w.start) windows.set(key, { harness: e.harness, agent: e.agent, start: ts, end: w?.end ?? NaN })
      } else if (e.event === 'job_end') {
        const w = windows.get(key)
        if (w && (Number.isNaN(w.end) || ts > w.end)) w.end = ts
      }
    }
  }
  for (const w of windows.values()) {
    if (!isProxyBacked(w.harness, w.agent)) continue
    const end = Number.isNaN(w.end) ? Date.now() : w.end
    if (w.start <= endMs && end >= startMs) return true
  }
  return false
}
