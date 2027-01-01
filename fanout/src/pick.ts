import { spendingRefusal, accounts, agentOf, legacyOrder } from './accounts'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { type Billing, type CatalogRow, kindInfo } from './catalog'
import { rowClass } from './dataclass'
import { adapterFor } from './adapters/index'
import { formatLocalHM } from './result'
import { compareRows } from './rank'
import { nowMs } from './clock'
import { runDir } from './paths'
import { resolveEffort } from './effort'
import { isCooling, readLearned, readState, trialStanding } from './state'

export interface PickInput {
  kind: string
  startTier?: number
  harness?: string
  briefBytes: number
  dataClass: 'public' | 'private'
  noPaid?: boolean
  named?: CatalogRow
  includeCooling?: boolean
}

export interface Candidate {
  row: CatalogRow
  effort: string
}

export function billingRank(b: Billing): number {
  if (b === 'free' || b === 'subscription') return 0
  if (b === 'paid') return 1
  return 2
}

/** Leases of other chains that hold a trial row: a second job routes elsewhere. */
export function leasedTrialKeys(): Set<string> {
  const out = new Set<string>()
  let files: string[] = []
  try {
    files = readdirSync(runDir())
  } catch {
    return out
  }
  for (const f of files) {
    if (!f.endsWith('.lease')) continue
    try {
      const data = JSON.parse(readFileSync(join(runDir(), f), 'utf8')) as {
        pid?: unknown
        harness?: unknown
        model?: unknown
      }
      if (
        data.pid !== process.pid &&
        typeof data.harness === 'string' &&
        typeof data.model === 'string' &&
        data.harness !== '' &&
        data.model !== ''
      ) {
        out.add(`${data.harness}/${data.model}`)
      }
    } catch {
      // unreadable leases are skipped
    }
  }
  return out
}

export function refusalReason(
  row: CatalogRow,
  input: PickInput,
  state = readState(nowMs()),
  learned = readLearned()
): string | undefined {
  if (row.status === 'retired' || learned.gone.has(`${row.harness}/${row.model}`)) return 'is retired'
  const denied = spendingRefusal(row.harness, row.model, input.noPaid)
  if (denied) return denied
  if (input.dataClass === 'private' && rowClass(row, adapterFor(row.harness)) === 'public-only')
    return 'is public-only and this chunk is private'
  if (input.noPaid && (row.billing === 'paid' || row.billing === 'per_call')) return 'costs money and --no-paid is set'
  if (input.briefBytes < row.minBriefBytes) return `is not eligible for this brief (minimum ${row.minBriefBytes} bytes)`
  if (input.startTier !== undefined && row.tier < input.startTier) return 'is not eligible for this tier'
  const cooling = isCooling(state, row)
  if (!input.includeCooling && cooling)
    return `is cooling down until ${formatLocalHM(cooling.until)}, ${cooling.outcome}`
  const named = input.named?.harness === row.harness && input.named.model === row.model
  if (!named && row.status === 'trial' && trialStanding(row, learned, state.now) === 'hidden')
    return 'has no proof of compatibility yet'
}

/** Why a named row stops the whole command. A named row that is only busy or too early falls back instead, unless pinned. */
export function namedRefusal(row: CatalogRow, input: PickInput, pin = false): string | undefined {
  if (pin) return refusalReason(row, input)
  const lasting = refusalReason(row, { ...input, includeCooling: true, briefBytes: Infinity, startTier: undefined })
  return lasting === 'is retired' ? undefined : lasting
}

export function noCandidates(rows: CatalogRow[]): string {
  for (const row of rows) {
    const reason = spendingRefusal(row.harness, row.model)
    if (reason && row.status !== 'retired') return `REFUSED ${row.harness}/${row.model} ${reason}`
  }
  return 'REFUSED no eligible candidate'
}

export function candidates(rows: CatalogRow[], input: PickInput): Candidate[] {
  const startTier = input.startTier ?? kindInfo(input.kind).tier
  const now = nowMs()
  const state = readState(now)
  const learned = readLearned()
  const leased = leasedTrialKeys()
  const proven: Candidate[] = []
  const trials: Candidate[] = []
  let namedTrial: Candidate | undefined
  for (const row of rows) {
    const key = `${row.harness}/${row.model}`
    if (row.tier < startTier || refusalReason(row, input, state, learned)) continue
    let display = row
    if (row.status === 'trial') {
      const standing = trialStanding(row, learned, now)
      if (standing === 'hidden' || (standing === 'trial-last' && leased.has(key))) {
        if (row === input.named) namedTrial = { row, effort: row.efforts[0] ?? '' }
        continue
      }
      if (standing === 'promoted') display = { ...row, status: 'active' }
    }
    const cand = { row: display, effort: row.efforts[0] ?? '' }
    if (display.status === 'active') proven.push(cand)
    else trials.push(cand)
  }
  proven.sort((a, b) => compareRows(a, b, input.kind))
  trials.sort((a, b) => compareRows(a, b, input.kind))
  const tiers = [...new Set([...proven, ...trials].map((c) => c.row.tier))].sort((a, b) => a - b)
  const withEffort: Candidate[] = tiers.flatMap((t) => [
    ...proven.filter((c) => c.row.tier === t),
    ...trials.filter((c) => c.row.tier === t)
  ])
  const pref = input.harness
  if (pref && withEffort.length > 0) {
    const firstTier = withEffort[0].row.tier
    const idx = withEffort.findIndex((c) => c.row.harness === pref && c.row.tier === firstTier)
    if (idx > 0) {
      const [moved] = withEffort.splice(idx, 1)
      withEffort.unshift(moved)
    }
  }
  if (namedTrial) withEffort.unshift(namedTrial)
  return withEffort
}

export function nextCandidate(
  ordered: Candidate[],
  tried: Set<string>,
  skippedHarness: Set<string>,
  extra?: Set<string>
): Candidate | undefined {
  return ordered.find(
    (c) =>
      !tried.has(`${c.row.harness}/${c.row.model}`) &&
      !skippedHarness.has(c.row.harness) &&
      !extra?.has(`${c.row.harness}/${c.row.model}`)
  )
}

/** Ordered climb rungs for a row: the row's own default first, then its climb list. */
export function climbSteps(row: CatalogRow): { model: string; effort: string }[] {
  const steps = [{ model: row.model, effort: row.efforts[0] ?? '' }]
  for (const entry of row.climb) {
    const at = entry.indexOf('@')
    if (at >= 0) steps.push({ model: entry.slice(0, at), effort: entry.slice(at + 1) })
    else steps.push({ model: entry, effort: '' })
  }
  return steps
}

export interface Rung {
  row: CatalogRow
  effort: string
}

/** Next rung after a finished job: the following climb step, else the best row one tier above. */
export function nextRung(
  job: { harness: string; model: string; effort?: string; tier: number },
  rows: CatalogRow[],
  o: PickInput
): Rung | 'top' | undefined {
  const state = readState(nowMs())
  const learned = readLearned()
  const jobRow = rows.find((r) => r.harness === job.harness && r.model === job.model)
  if (jobRow) {
    const steps = climbSteps(jobRow)
    const jobEffort = job.effort ?? ''
    let idx = steps.findIndex((s) => s.model === job.model && (s.effort === '' || s.effort === jobEffort))
    if (idx < 0) idx = steps.findIndex((s) => s.model === job.model)
    for (const step of steps.slice(idx + 1)) {
      const target = rows.find((r) => r.harness === job.harness && r.model === step.model)
      if (!target || refusalReason(target, o, state, learned)) continue
      return { row: target, effort: step.effort || target.efforts[0] || '' }
    }
  }
  const jobTier = jobRow ? jobRow.tier : job.tier
  if (jobTier >= 3) return 'top'
  const above = candidates(rows, { ...o, startTier: jobTier + 1 })
  const first = above[0]
  return first ? { row: first.row, effort: first.effort } : undefined
}

/** Resolve `<harness>/<model>` or a bare model id to a catalog row. Ambiguity resolves to the top-ranked row. */
export function resolveModel(rows: CatalogRow[], spec: string, harness?: string): CatalogRow | undefined {
  const slash = spec.indexOf('/')
  if (slash >= 0) {
    const h = spec.slice(0, slash)
    const m = spec.slice(slash + 1)
    if (harness && h !== harness) return undefined
    return rows.find((r) => r.harness === h && r.model === m)
  }
  const matches = rows.filter((r) => r.model === spec && (!harness || r.harness === harness))
  if (matches.length === 0) return undefined
  matches.sort((a, b) => {
    if (a.tier !== b.tier) return a.tier - b.tier
    const br = billingRank(a.billing) - billingRank(b.billing)
    if (br !== 0) return br
    // The original bare-model tie used the literal keys (claude before claude2).
    if (legacyOrder()) {
      const ka = `${a.harness}/${a.model}`
      const kb = `${b.harness}/${b.model}`
      return ka < kb ? -1 : ka > kb ? 1 : 0
    }
    const order = accounts()
    const left = order.find((x) => x.id === a.harness)
    const right = order.find((x) => x.id === b.harness)
    if (left && right && (left.reserve || right.reserve || left.agent === right.agent)) {
      return Number(!!left.reserve) - Number(!!right.reserve) || order.indexOf(left) - order.indexOf(right)
    }
    const ka = `${agentOf(a.harness)}/${a.model}`
    const kb = `${agentOf(b.harness)}/${b.model}`
    return ka < kb ? -1 : ka > kb ? 1 : 0
  })
  return matches[0]
}

/**
 * Apply `--effort` to the head of a candidate list, the same way for `run` and
 * `pick`: a refusal text for an effort the head cannot take, else an optional
 * clamp note. The head entry is replaced in place.
 */
export function applyEffort(list: Candidate[], requested: string): { refuse: string } | { note?: string } {
  const target = list[0].row
  const key = `${target.harness}/${target.model}`
  const resolved = resolveEffort(target, requested)
  if ('refuse' in resolved) {
    return {
      refuse:
        resolved.refuse === 'none'
          ? `${key} takes no effort option`
          : `effort ${requested} is not one of ${resolved.supported.join('|')} for ${key}`
    }
  }
  list[0] = { ...list[0], effort: resolved.effort }
  return resolved.clamped
    ? { note: `NOTE effort ${requested} → ${resolved.effort} for ${key} (supported: ${resolved.supported.join('|')})` }
    : {}
}
