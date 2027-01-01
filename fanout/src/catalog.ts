import { existsSync, readFileSync, lstatSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { parseCsv } from './csv'
import { orderEfforts } from './effort'
import { readBenchmarks, type BenchmarkMap } from './benchmarks'
import type { Billing } from './adapters/types'
import { accounts, agentOf, configured, paidBilling } from './accounts'
import { autoCatalogPath, catalogOverridePath, privateCatalogPath } from './paths'
// @ts-expect-error bun text import: inlined at bundle time, no type declarations
import bundledCsv from '../catalog/catalog.default.csv' with { type: 'text' }
import kindsJson from '../catalog/kinds.json'

export type { Billing }
export type DataClass = 'any' | 'public-only'
export type RowStatus = 'active' | 'trial' | 'retired'

export interface CatalogRow {
  harness: string
  model: string
  efforts: string[]
  /** Levels the worker CLI reports, low to high; empty when unknown. */
  effortsSupported: string[]
  tier: 1 | 2 | 3
  billing: Billing
  priceIn?: number
  priceCached?: number
  priceOut?: number
  priceCall?: number
  minBriefBytes: number
  dataClass: DataClass
  status: RowStatus
  family: string
  aliases: string[]
  aaSlug?: string
  climb: string[]
  upstream?: string
  note?: string
}

export interface KindInfo {
  tier: number
  writes: boolean
  prior?: [number, number, number]
}

const BILLINGS: Billing[] = ['subscription', 'free', 'paid', 'per_call']
const STATUSES: RowStatus[] = ['active', 'trial', 'retired']

function num(v: string): number | undefined {
  if (v === '') return undefined
  const n = Number(v)
  return Number.isFinite(n) ? n : undefined
}

function splitPipe(v: string): string[] {
  return v
    .split('|')
    .map((s) => s.trim())
    .filter(Boolean)
}

function parseRow(raw: Record<string, string>, inheritPrices = false): { row?: CatalogRow; error?: string } {
  const key = `${raw.harness}/${raw.model}`
  const tier = num(raw.tier ?? '')
  if (tier !== 1 && tier !== 2 && tier !== 3) return { error: `${key}: tier must be 1, 2 or 3` }
  const billing = (raw.billing ?? '') as Billing
  if (!BILLINGS.includes(billing)) return { error: `${key}: unknown billing ${raw.billing}` }
  const status = (raw.status ?? '') as RowStatus
  if (!STATUSES.includes(status)) return { error: `${key}: unknown status ${raw.status}` }
  const priceIn = num(raw.price_in ?? '')
  const priceCached = num(raw.price_cached ?? '')
  const priceOut = num(raw.price_out ?? '')
  const priceCall = num(raw.price_call ?? '')
  if (!inheritPrices && billing === 'paid' && (priceIn === undefined || priceOut === undefined)) {
    return { error: `${key}: paid row needs price_in and price_out` }
  }
  if (!inheritPrices && billing === 'per_call' && priceCall === undefined) {
    return { error: `${key}: per_call row needs price_call` }
  }
  const dataClass = (raw.data_class ?? '') === '' ? 'any' : raw.data_class
  if (dataClass !== 'any' && dataClass !== 'public-only') {
    return { error: `${key}: unknown data_class ${raw.data_class}` }
  }
  const row: CatalogRow = {
    harness: raw.harness,
    model: raw.model,
    efforts: splitPipe(raw.efforts ?? ''),
    effortsSupported: orderEfforts(splitPipe(raw.efforts_supported ?? '')),
    tier,
    billing,
    minBriefBytes: num(raw.min_brief_bytes ?? '') ?? 0,
    dataClass,
    status,
    family: raw.family || raw.model,
    aliases: splitPipe(raw.aliases ?? ''),
    climb: splitPipe(raw.climb ?? '')
  }
  if (priceIn !== undefined) row.priceIn = priceIn
  if (priceCached !== undefined) row.priceCached = priceCached
  if (priceOut !== undefined) row.priceOut = priceOut
  if (priceCall !== undefined) row.priceCall = priceCall
  if (raw.aa_slug) row.aaSlug = raw.aa_slug
  if (raw.upstream) row.upstream = raw.upstream
  if (raw.note) row.note = raw.note
  return { row }
}

function mergeInto(base: CatalogRow, raw: Record<string, string>): void {
  if (raw.efforts !== '' && raw.efforts !== undefined) base.efforts = splitPipe(raw.efforts)
  if (raw.efforts_supported !== '' && raw.efforts_supported !== undefined) {
    base.effortsSupported = orderEfforts(splitPipe(raw.efforts_supported))
  }
  if (raw.tier !== '' && raw.tier !== undefined) {
    const t = num(raw.tier)
    if (t === 1 || t === 2 || t === 3) base.tier = t
  }
  if (raw.billing !== '' && raw.billing !== undefined && BILLINGS.includes(raw.billing as Billing)) {
    base.billing = raw.billing as Billing
  }
  const priceIn = num(raw.price_in ?? '')
  if (priceIn !== undefined) base.priceIn = priceIn
  const priceCached = num(raw.price_cached ?? '')
  if (priceCached !== undefined) base.priceCached = priceCached
  const priceOut = num(raw.price_out ?? '')
  if (priceOut !== undefined) base.priceOut = priceOut
  const priceCall = num(raw.price_call ?? '')
  if (priceCall !== undefined) base.priceCall = priceCall
  const minBrief = num(raw.min_brief_bytes ?? '')
  if (minBrief !== undefined) base.minBriefBytes = minBrief
  if (raw.data_class === 'any' || raw.data_class === 'public-only') base.dataClass = raw.data_class
  if (raw.status === 'active' || raw.status === 'trial' || raw.status === 'retired') base.status = raw.status
  if (raw.family) base.family = raw.family
  if (raw.aliases !== '' && raw.aliases !== undefined) base.aliases = splitPipe(raw.aliases)
  if (raw.aa_slug) base.aaSlug = raw.aa_slug
  if (raw.climb !== '' && raw.climb !== undefined) base.climb = splitPipe(raw.climb)
  if (raw.upstream) base.upstream = raw.upstream
  if (raw.note) base.note = raw.note
}

function blankRow(harness: string, model: string): CatalogRow {
  return {
    harness,
    model,
    efforts: [],
    effortsSupported: [],
    tier: 2,
    billing: 'subscription',
    minBriefBytes: 0,
    dataClass: 'any',
    status: 'active',
    family: model,
    aliases: [],
    climb: []
  }
}

function validateFinal(row: CatalogRow): string | undefined {
  const key = `${row.harness}/${row.model}`
  if (row.tier !== 1 && row.tier !== 2 && row.tier !== 3) return `${key}: tier must be 1, 2 or 3`
  if (!BILLINGS.includes(row.billing)) return `${key}: unknown billing ${row.billing}`
  if (!STATUSES.includes(row.status)) return `${key}: unknown status ${row.status}`
  if (row.billing === 'paid' && (row.priceIn === undefined || row.priceOut === undefined)) {
    return `${key}: paid row needs price_in and price_out`
  }
  if (row.billing === 'per_call' && row.priceCall === undefined) {
    return `${key}: per_call row needs price_call`
  }
  return undefined
}

function readAutoRows(): Record<string, string>[] {
  const path = autoCatalogPath()
  if (!existsSync(path)) return []
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as { rows?: Record<string, unknown>[] }
    if (!Array.isArray(parsed.rows)) return []
    return parsed.rows.map((r) => {
      const out: Record<string, string> = {}
      for (const [k, v] of Object.entries(r)) {
        if (v === undefined || v === null) out[k] = ''
        else if (Array.isArray(v)) out[k] = v.join('|')
        else out[k] = String(v)
      }
      return out
    })
  } catch {
    return []
  }
}

function readCsvFile(path: string): Record<string, string>[] {
  if (!existsSync(path)) return []
  try {
    return parseCsv(readFileSync(path, 'utf8'))
  } catch {
    return []
  }
}

export interface LoadedCatalog {
  rows: CatalogRow[]
  warnings: string[]
  fatal?: string
}

const PRIVATE_UNREADABLE = 'REFUSED cannot read ~/.config/agent-ops/catalog.csv'

function readSharedRows(warnings: string[]): Record<string, string>[] {
  try {
    const path = join(dirname(privateCatalogPath()), 'catalog.shared.csv')
    const info = lstatSync(path, { throwIfNoEntry: false })
    if (!info) return []
    if (!info.isFile() || info.size > 20 * 1024 ** 2) throw Error()
    const text = new TextDecoder('utf-8', { fatal: true }).decode(readFileSync(path))
    const rows = parseCsv(text)
    if (!rows.length || text.includes('\0') || text.split('"').length % 2 === 0) throw Error()
    return rows.map((r) => {
      const { harness, model, tier, status, data_class } = r
      if (!harness || !model || (tier && !/^[123]$/.test(tier))) throw Error()
      if (status && !STATUSES.includes(status as RowStatus)) throw Error()
      if (data_class && data_class !== 'any' && data_class !== 'public-only') throw Error()
      const row: Record<string, string> = { harness, model }
      for (const field of [
        'tier',
        'status',
        'efforts',
        'note',
        'price_in',
        'price_cached',
        'price_out',
        'price_call'
      ]) {
        if (!r[field]) continue
        if (field.startsWith('price_') && !(Number.isFinite(+r[field]) && +r[field] >= 0)) throw Error()
        row[field] = r[field]
      }
      if (data_class === 'public-only') row.data_class = data_class
      return row
    })
  } catch {
    warnings.push('WARN unreadable or invalid ~/.config/agent-ops/catalog.shared.csv. Using local catalogs.')
    return []
  }
}

function readPrivateRows(): { rows: Record<string, string>[]; fatal?: string } {
  const path = privateCatalogPath()
  if (!existsSync(path)) return { rows: [] }
  let text: string
  try {
    text = readFileSync(path, 'utf8')
  } catch {
    return { rows: [], fatal: PRIVATE_UNREADABLE }
  }
  let parsed: Record<string, string>[]
  try {
    parsed = parseCsv(text)
  } catch {
    return { rows: [], fatal: PRIVATE_UNREADABLE }
  }
  if (text.trim() !== '' && parsed.length > 0) {
    // Every row shares the header's keys, so the first row tells whether the
    // private file has the key columns at all. Rows with empty values are
    // still skipped row by row, as before.
    if (!('harness' in parsed[0]) || !('model' in parsed[0])) return { rows: [], fatal: PRIVATE_UNREADABLE }
  }
  return { rows: parsed }
}

export function loadCatalog(history = false): LoadedCatalog {
  const warnings: string[] = []
  // Artificial Analysis prices fill only the missing prices of auto rows,
  // before validation, so a newly priced auto row becomes routable.
  // A default or private price is never overridden.
  let bench: BenchmarkMap = {}
  try {
    bench = readBenchmarks()
  } catch {
    bench = {}
  }
  const override = catalogOverridePath()
  const defaultRaw = override ? readCsvFile(override) : parseCsv(bundledCsv)
  const privateRows = readPrivateRows()
  if (privateRows.fatal) return { rows: [], warnings, fatal: privateRows.fatal }
  // Discovery records what each CLI supports in the auto catalog, also for
  // models the default or private catalog defines. Those layers replace the
  // auto row, so keep the levels apart and fill them in at the end.
  const autoRaw = readAutoRows()
  const autoSupported = new Map<string, string[]>()
  for (const r of autoRaw) {
    const levels = splitPipe(r.efforts_supported ?? '')
    if (r.harness && r.model && levels.length > 0) autoSupported.set(`${r.harness}/${r.model}`, orderEfforts(levels))
  }
  const shared = new Map(readSharedRows(warnings).map((r) => [`${r.harness}/${r.model}`, r]))
  function applyShared(row: CatalogRow) {
    const override = shared.get(`${row.harness}/${row.model}`) ?? shared.get(`${row.harness}/*`)
    if (override) mergeInto(row, override)
  }
  const layers: { raw: Record<string, string>[]; replace: boolean; silent: boolean }[] = [
    { raw: autoRaw, replace: true, silent: true },
    { raw: defaultRaw, replace: true, silent: false },
    { raw: privateRows.rows, replace: false, silent: false }
  ]
  const rows = new Map<string, { row: CatalogRow; specLayer: number; waiting?: boolean }>()
  const wildcards: { raw: Record<string, string>[]; layer: number }[] = []
  layers.forEach(({ raw, replace, silent }, layer) => {
    // Keep the discovery layer so siblings still inherit billing and restrictions.
    if (raw === privateRows.rows && shared.size) for (const { row } of rows.values()) applyShared(row)
    const layerWildcards: Record<string, string>[] = []
    for (const r of raw) {
      if (!r.harness || !r.model) continue
      if (r.model === '*') {
        layerWildcards.push(r)
        continue
      }
      const key = `${r.harness}/${r.model}`
      if (replace) {
        let raw = r
        if (layer === 0) {
          const b = bench[`${r.harness}/${r.model}`] ?? bench[`${agentOf(r.harness)}/${r.model}`]
          if (b) {
            if ((r.price_in ?? '') === '' && typeof b.aa_price_in === 'number')
              raw = { ...raw, price_in: String(b.aa_price_in) }
            if ((r.price_out ?? '') === '' && typeof b.aa_price_out === 'number') {
              raw = { ...raw, price_out: String(b.aa_price_out) }
            }
          }
        }
        const parsed = parseRow(fullRow(raw), layer === 0 && agentOf(r.harness) !== r.harness)
        if (!parsed.row) {
          if (!silent) warnings.push(`WARN catalog row skipped: ${parsed.error}`)
          continue
        }
        rows.set(key, { row: parsed.row, specLayer: layer })
      } else {
        const t = (r.tier ?? '').trim()
        if (t !== '' && t !== '1' && t !== '2' && t !== '3') {
          warnings.push(`WARN private catalog ${key}: tier ${t} ignored, tier must be 1, 2 or 3`)
        }
        const existing = rows.get(key)
        if (existing) {
          mergeInto(existing.row, r)
          existing.specLayer = layer
        } else {
          const fresh = blankRow(r.harness, r.model)
          mergeInto(fresh, r)
          // No lower layer knows this model yet. Without its own billing the
          // row would default to a free subscription, so it waits for
          // discovery or the default catalog instead of routing.
          const waiting = !BILLINGS.includes((r.billing ?? '') as Billing)
          rows.set(key, { row: fresh, specLayer: layer, waiting })
        }
      }
    }
    wildcards.push({ raw: layerWildcards, layer })
  })
  const applyWildcards = (wanted: (harness: string) => boolean): void => {
    for (const { raw, layer } of wildcards) {
      for (const w of raw) {
        if (!wanted(w.harness)) continue
        for (const entry of rows.values()) {
          if (entry.row.harness !== w.harness) continue
          if (entry.specLayer >= layer) continue
          mergeInto(entry.row, { ...w, harness: entry.row.harness, model: entry.row.model })
        }
      }
    }
  }
  // A discovered row of a sibling harness (codex2) takes its tier, status and
  // efforts from the primary's row (codex) once the primary's own wildcards
  // have applied. The sibling's wildcards run after, so a `codex2,*` line wins.
  applyWildcards((h) => agentOf(h) === h)
  // Claude has no listing. Clone its final template before applying the
  // account's private overrides. The legacy second login has its own rows.
  for (const a of accounts()) {
    if (a.agent !== 'claude' || a.id === a.agent || a.id === 'claude2') continue
    for (const { row, waiting } of rows.values()) {
      if (row.harness !== a.agent || waiting) continue
      const key = `${a.id}/${row.model}`
      const specific = privateRows.rows.filter((r) => r.harness === a.id && r.model === row.model)
      const copy = { ...row, harness: a.id }
      applyShared(copy)
      for (const r of specific) mergeInto(copy, r)
      if (!rows.has(key) || rows.get(key)?.waiting || specific.length)
        rows.set(key, { row: copy, specLayer: specific.length ? 2 : 0 })
    }
  }
  for (const entry of rows.values()) {
    const agent = agentOf(entry.row.harness)
    if (agent === entry.row.harness || entry.specLayer !== 0 || entry.row.harness === 'claude2') continue
    const primary = rows.get(`${agent}/${entry.row.model}`)
    if (!primary || primary.waiting) continue
    const { harness, model, effortsSupported } = entry.row
    Object.assign(entry.row, primary.row, { harness, model })
    entry.row.efforts = [...primary.row.efforts]
    entry.row.aliases = [...primary.row.aliases]
    entry.row.climb = [...primary.row.climb]
    entry.row.effortsSupported = effortsSupported.length > 0 ? effortsSupported : [...primary.row.effortsSupported]
    applyShared(entry.row)
  }
  applyWildcards((h) => agentOf(h) !== h)
  const out: CatalogRow[] = []
  for (const [key, entry] of rows) {
    if (entry.waiting) continue
    // A sibling harness whose account home is missing is not set up here.
    if (!history && !configured(entry.row.harness)) continue
    const { harness, model, billing } = entry.row
    if ((billing === 'subscription' || billing === 'free') && paidBilling(harness, model)) entry.row.billing = 'paid'
    const problem = validateFinal(entry.row)
    if (problem) {
      const autoOnly = entry.specLayer === 0
      if (!(autoOnly && /needs price/.test(problem))) warnings.push(`WARN catalog row skipped: ${problem}`)
      continue
    }
    if (entry.row.effortsSupported.length === 0) {
      const learned = autoSupported.get(key)
      if (learned) entry.row.effortsSupported = learned
    }
    out.push(entry.row)
  }
  return { rows: out, warnings }
}

function fullRow(r: Record<string, string>): Record<string, string> {
  return {
    harness: r.harness ?? '',
    model: r.model ?? '',
    efforts: r.efforts ?? '',
    efforts_supported: r.efforts_supported ?? '',
    tier: r.tier ?? '',
    billing: r.billing ?? '',
    price_in: r.price_in ?? '',
    price_cached: r.price_cached ?? '',
    price_out: r.price_out ?? '',
    price_call: r.price_call ?? '',
    min_brief_bytes: r.min_brief_bytes ?? '',
    data_class: r.data_class ?? '',
    status: r.status ?? '',
    family: r.family ?? '',
    aliases: r.aliases ?? '',
    aa_slug: r.aa_slug ?? '',
    climb: r.climb ?? '',
    upstream: r.upstream ?? '',
    note: r.note ?? ''
  }
}

export function kindInfo(kind: string): KindInfo {
  try {
    const kinds = kindsJson as unknown as Record<string, KindInfo>
    const found = kinds[kind]
    if (found) return found
  } catch {
    // fall through to the edit default
  }
  return { tier: 2, writes: true, prior: [300000, 600000, 30000] }
}

/** Every kind `run` and `pick` accept, in catalog order. */
export function kindNames(): string[] {
  return Object.keys(kindsJson as unknown as Record<string, KindInfo>)
}

/** The refusal text for a kind outside the catalog, or undefined when it is valid. */
export function unknownKindMessage(kind: string): string | undefined {
  const names = kindNames()
  if (names.includes(kind)) return undefined
  return `unknown kind ${kind}; valid kinds: ${names.join(', ')}`
}

/** Historical lookups may use an inactive ID or its agent's template. */
export function historicalRow(harness: string, model: string, agent = agentOf(harness)): CatalogRow | undefined {
  const { rows } = loadCatalog(true)
  const found =
    rows.find((r) => r.harness === harness && r.model === model) ??
    rows.find((r) => r.harness === agent && r.model === model)
  return found && { ...found, harness }
}
