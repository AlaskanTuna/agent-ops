import { commandName } from '../self'
import { join } from 'node:path'
// @ts-expect-error bun text import: inlined at bundle time, no type declarations
import insightsSql from '../../sql/insights.sql' with { type: 'text' }
import { registerCommand } from '../cli'
import { DAY_MS, nowMs } from '../clock'
import { DUCKDB_MISSING, duckdbJson } from '../duckdb'
import { readEvents } from '../events'
import { dataDir, homeDir } from '../paths'

function usage(): string {
  return `usage: ${commandName} insights [--since 7d]`
}

interface Row {
  period: string
  sessions: number | string
  turns: number | string
  ctx_tokens: number
  output_tokens: number
  cache_hit_pct: number
  over_400k_pct: number
  avg_turn_ctx: number
  start_ctx: number
}

function tokens(n: number | undefined | null): string {
  if (typeof n !== 'number' || !Number.isFinite(n)) return '-'
  if (n >= 1e9) return `${(n / 1e9).toFixed(2)}B`
  if (n >= 1e6) return `${(n / 1e6).toFixed(1)}M`
  return `${Math.round(n / 1e3)}k`
}

function pct(n: number | undefined | null): string {
  return typeof n === 'number' && Number.isFinite(n) ? `${Math.round(n)}%` : '-'
}

interface WorkerRow {
  jobs: number
  ok: number
  fresh: number
  cached: number
  usd: number
}

/** Worker totals per harness from the ledger, upkeep's own probes excluded. */
export function workerRows(sinceMs: number): Map<string, WorkerRow> {
  const out = new Map<string, WorkerRow>()
  for (const e of readEvents(sinceMs)) {
    if (e.event !== 'job_end' || e.caller === 'upkeep') continue
    const key = String(e.harness)
    const r = out.get(key) ?? { jobs: 0, ok: 0, fresh: 0, cached: 0, usd: 0 }
    r.jobs += 1
    if (e.outcome === 'ok') r.ok += 1
    if (typeof e.tokens_in === 'number') r.fresh += e.tokens_in
    if (typeof e.tokens_cached === 'number') r.cached += e.tokens_cached
    if (typeof e.cost_usd === 'number') r.usd += e.cost_usd
    out.set(key, r)
  }
  return out
}

export async function runInsights(rawArgs: string[]): Promise<number> {
  let days = 7
  const args = [...rawArgs]
  while (args.length > 0) {
    const m = args.shift() === '--since' ? /^([1-9]\d*)d$/.exec(args.shift() ?? '') : null
    if (!m) {
      console.error(usage())
      return 2
    }
    days = Number(m[1])
  }
  const now = nowMs()
  const mid = now - days * DAY_MS
  const glob = join(process.env.CLAUDE_CONFIG_DIR ?? join(homeDir(), '.claude'), 'projects', '*', '**', '*.jsonl')
  let rows: Row[]
  try {
    rows = (await duckdbJson(
      (insightsSql as string)
        .replaceAll('__FROM_TS__', new Date(mid - days * DAY_MS).toISOString())
        .replaceAll('__MID_TS__', new Date(mid).toISOString()),
      { glob, dir: join(dataDir(), 'index') }
    )) as unknown as Row[]
  } catch (err) {
    console.error(err instanceof Error ? err.message : DUCKDB_MISSING)
    return 1
  }
  const cur = rows.find((r) => r.period === 'now')
  const old = rows.find((r) => r.period === 'before')
  const line = (label: string, f: (r: Row | undefined) => string): void =>
    console.log(`  ${label.padEnd(34)} ${f(cur).padStart(9)} ${f(old).padStart(9)}`)
  console.log(`CLAUDE CODE${''.padEnd(25)} ${`last ${days}d`.padStart(9)} ${'before'.padStart(9)}`)
  line('sessions', (r) => String(r?.sessions ?? '-'))
  line('tokens read', (r) => tokens(r?.ctx_tokens))
  line('tokens written by the model', (r) => tokens(r?.output_tokens))
  line('context at session start', (r) => tokens(r?.start_ctx))
  line('context on an average turn', (r) => tokens(r?.avg_turn_ctx))
  line('share read above 400k context', (r) => pct(r?.over_400k_pct))
  line('cache hit', (r) => pct(r?.cache_hit_pct))
  console.log(`\nWORKERS, last ${days}d      jobs    ok  cache hit     cost`)
  const workers = [...workerRows(mid)].sort((a, b) => b[1].jobs - a[1].jobs)
  for (const [h, r] of workers) {
    const all = r.fresh + r.cached
    const hit = all > 0 ? pct((100 * r.cached) / all) : 'n/a'
    console.log(
      `  ${h.padEnd(20)} ${String(r.jobs).padStart(5)} ${pct((100 * r.ok) / r.jobs).padStart(5)} ${hit.padStart(10)} ${(r.usd > 0 ? `$${r.usd.toFixed(2)}` : '-').padStart(8)}`
    )
  }
  return 0
}

registerCommand('insights', runInsights)
