import { builtinAccount, workerFolder, type Account } from '../accounts'
import type { BuildInput, BuiltCommand, Classified, ModelInfo, Preflight, RunOutput } from './types'
import { SkipCandidate } from './types'
import { ClaudeCliAdapter, type ClaudeCliConfig } from './claude-cli'
import { modelIds, proxyModels, readProxyConfig, upstreamOf, UNVERIFIED_UPSTREAM, ensureProxy } from './proxy'
import { upstreamClass } from '../dataclass'
import type { Rule } from '../classify'

import riverJson from '../../patterns/river.json'

function riverRules(): Rule[] {
  try {
    const rules = (riverJson as { rules: Rule[] }).rules
    return Array.isArray(rules) ? rules : []
  } catch {
    return []
  }
}

function riverConfig(a: Account): ClaudeCliConfig {
  return {
    name: a.id,
    configDir: workerFolder(a),
    baseUrl: () => `http://127.0.0.1:${readProxyConfig(a).port}`,
    token: () => {
      try {
        return readProxyConfig(a).token
      } catch {
        return undefined
      }
    },
    missingKeyNote: 'proxy config unreadable; check FANOUT_PROXY_DIR or ~/.cli-proxy-api/config.yaml',
    defaults: { timeoutS: 1500, maxTurns: 120 },
    billing: 'paid'
  }
}

function lastJsonApiStatus(stdout: string): number | undefined {
  const lines = stdout.split('\n')
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i].trim()
    if (!line) continue
    try {
      const parsed: unknown = JSON.parse(line)
      if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const status = (parsed as Record<string, unknown>).api_error_status
        if (typeof status === 'number') return status
        return undefined
      }
    } catch {
      // not JSON; keep scanning older lines
    }
  }
  return undefined
}

interface RiverPrice {
  priceIn?: number
  priceCached?: number
  priceOut?: number
}

// River's public price list (USD per 1M tokens), keyed by River model id.
// A down or changed endpoint leaves every route unpriced, never wrongly priced.
async function riverPrices(): Promise<Map<string, RiverPrice>> {
  const out = new Map<string, RiverPrice>()
  const url = process.env.FANOUT_RIVER_PRICING_URL ?? 'https://console.river.ai/api/public/pricing'
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(15000) })
    if (!res.ok) return out
    const body = (await res.json()) as { inference?: unknown }
    if (!Array.isArray(body?.inference)) return out
    const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined)
    for (const item of body.inference) {
      if (typeof item !== 'object' || item === null) continue
      const r = item as Record<string, unknown>
      if (typeof r.model !== 'string' || r.model === '') continue
      const p: RiverPrice = { priceIn: num(r.input), priceCached: num(r.cached_input), priceOut: num(r.output) }
      if (p.priceIn !== undefined && p.priceOut !== undefined) out.set(r.model, p)
    }
  } catch {
    // keep routes unpriced; discovery still lists them
  }
  return out
}

function riverAliases(a: Account): string[] {
  try {
    return (
      readProxyConfig(a)
        .providers.find((p) => p.name === 'river')
        ?.models.map((m) => m.alias ?? m.name) ?? []
    )
  } catch {
    return []
  }
}

export class RiverAdapter extends ClaudeCliAdapter {
  readonly proxyBacked = true
  constructor(private account = builtinAccount('river')) {
    super(riverConfig(account), riverRules())
  }

  override build(i: BuildInput): BuiltCommand {
    try {
      readProxyConfig(this.account)
    } catch {
      throw new SkipCandidate('river: proxy config unreadable')
    }
    if (!ensureProxy(this.account)) throw new SkipCandidate('river: proxy not reachable')
    return super.build(i)
  }

  upstream(model: string): string | undefined {
    // River upstreams are class any unless they match the contributor,
    // stealth or :free rule; only an unreadable config hides the row.
    try {
      return upstreamOf('river', model, this.account)
    } catch {
      return UNVERIFIED_UPSTREAM
    }
  }

  override classify(r: RunOutput, nowMs: number): Classified {
    if (r.timedOut) return { outcome: 'timeout' }
    // The base maps every 403 to exhausted credit; on river 403 is an auth
    // error. 404 is a retired alias. The concurrency rule below keeps its
    // 30 s backoff instead of the base's bare 429 shortcut.
    const status = lastJsonApiStatus(r.stdout)
    if (status === 401 || status === 403) return { outcome: 'auth_error', scope: 'account' }
    if (status === 404) return { outcome: 'model_unavailable', scope: 'model' }
    if (status === 429 && /model_concurrency/i.test(`${r.stderr}\n${r.stdout}`)) {
      return { outcome: 'rate_limited', scope: 'model', cooldownS: 30, pattern: 'river-concurrency' }
    }
    return super.classify(r, nowMs)
  }

  override async listModels(): Promise<ModelInfo[]> {
    const prices = await riverPrices()
    return riverAliases(this.account).map((model) => {
      const info: ModelInfo = { model, billing: 'paid' }
      try {
        const raw = upstreamOf('river', model, this.account)
        if (raw !== undefined && upstreamClass(raw) === 'public-only') info.dataClass = 'public-only'
        const price = raw !== undefined ? prices.get(raw) : undefined
        if (price) Object.assign(info, price)
      } catch {
        // an unreadable config still lists the alias; routing skips it
      }
      return info
    })
  }

  override async preflight(o?: { quick?: boolean }): Promise<Preflight> {
    if (!Bun.which(this.binary)) return { ok: false, outcome: 'model_unavailable', detail: 'claude not found on PATH' }
    let aliases: string[]
    try {
      readProxyConfig(this.account)
      aliases = riverAliases(this.account)
    } catch {
      return { ok: false, outcome: 'auth_error', detail: 'river: proxy config unreadable' }
    }
    if (o?.quick) return { ok: true }
    if (!ensureProxy(this.account))
      return { ok: false, outcome: 'model_unavailable', detail: 'river: proxy not reachable' }
    const live = new Set(modelIds(await proxyModels(this.account)))
    if (aliases.some((a) => live.has(a))) return { ok: true }
    return { ok: false, outcome: 'model_unavailable', detail: 'river: no river alias is listed by the proxy' }
  }
}
