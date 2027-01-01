import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  accounts,
  legacyOrder,
  loginHint,
  accountHome,
  agentOf,
  loginEnv,
  spendingRefusal,
  type Account as Login
} from './accounts'
import { providerKey } from './adapters/proxy'
import { nowIso, nowMs } from './clock'
import { writeDurable } from './durable'
import { readEvents } from './events'
import { dataDir, homeDir } from './paths'

// One board for every AI account on this machine. Subscriptions are asked
// through their own CLI (no tokens spent). Pay-as-you-go accounts use the
// provider's API where one exists, else the ledger's own cost figures.

export interface Meter {
  label: string
  leftPct: number
  /** ISO time, or the provider's own text when it gives no machine-readable time. */
  resets?: string
  /** Forecast: when it runs out at the recent pace; null when it lasts until it resets; absent when unknown. */
  emptyAt?: string | null
}

export interface Account {
  agent?: string
  name?: string
  id: string
  kind: 'subscription' | 'api'
  /** Set when the account cannot be used or read; says what to do. */
  problem?: string
  meters: Meter[]
  spentUsd?: number
  leftUsd?: number
  /** Where the money figures come from. */
  source?: 'provider' | 'ledger' | 'ledger+credit'
  note?: string
}

interface Credit {
  usd: number
  at: string
  expires?: string
}

interface UsageConfig {
  credits?: Record<string, Credit>
  agentrun?: { bin: string; config_home?: string }
}

const CLI_TIMEOUT_MS = 45000

function configPath(): string {
  return join(homeDir(), '.config', 'agent-ops', 'usage.json')
}

export function readUsageConfig(): UsageConfig {
  try {
    const o = JSON.parse(readFileSync(configPath(), 'utf8')) as unknown
    return o !== null && typeof o === 'object' && !Array.isArray(o) ? (o as UsageConfig) : {}
  } catch {
    return {}
  }
}

export function setCredit(id: string, usd: number): void {
  const cfg = readUsageConfig()
  const before = cfg.credits?.[id]
  cfg.credits = {
    ...cfg.credits,
    [id]: { usd, at: nowIso(), ...(before?.expires !== undefined ? { expires: before.expires } : {}) }
  }
  mkdirSync(join(homeDir(), '.config', 'agent-ops'), { recursive: true })
  writeDurable(configPath(), JSON.stringify(cfg, null, 2) + '\n')
}

/** A small fixed env: the caller's API keys and session variables would change which account a CLI uses. */
export function cliEnv(extra: Record<string, string> = {}): Record<string, string> {
  const out: Record<string, string> = {}
  for (const k of [
    'PATH',
    'HOME',
    'USER',
    'LOGNAME',
    'SHELL',
    'LANG',
    'LC_ALL',
    'TERM',
    'TZ',
    'DBUS_SESSION_BUS_ADDRESS',
    'XDG_RUNTIME_DIR'
  ]) {
    const v = process.env[k]
    if (v !== undefined) out[k] = v
  }
  return { ...out, ...extra }
}

async function cli(
  argv: string[],
  env: Record<string, string> = {}
): Promise<{ code: number; out: string } | undefined> {
  if (!Bun.which(argv[0], { PATH: process.env.PATH ?? '' }) && !existsSync(argv[0])) return undefined
  try {
    const p = Bun.spawn(argv, {
      stdin: 'ignore',
      stdout: 'pipe',
      stderr: 'ignore',
      cwd: tmpdir(),
      env: cliEnv(env),
      timeout: CLI_TIMEOUT_MS
    })
    const out = await new Response(p.stdout).text()
    return { code: await p.exited, out }
  } catch {
    return undefined
  }
}

/** `Current week (all models): 1% used · day 1 of 7 · resets Dec 22, 2pm (Asia/Singapore)` */
export function parseClaudeUsage(text: string): Meter[] {
  const out: Meter[] = []
  for (const line of text.split('\n')) {
    const m = /^Current (.+?): (\d+(?:\.\d+)?)% used(?:.*?resets (.+?))?\s*$/.exec(line.trim())
    if (!m) continue
    const label = m[1]
      .replace(/^week \(all models\)$/, 'week')
      .replace(/^week \((.+)\)$/, 'week $1')
      .replace(/^session.*$/, '5h')
    out.push({
      label,
      leftPct: Math.max(0, 100 - Number(m[2])),
      ...(m[3] ? { resets: m[3].replace(/ \([^)]*\)$/, '') } : {})
    })
  }
  return out
}

async function claudeAccount(id: string, configDir?: string): Promise<Account> {
  const a: Account = { id, kind: 'subscription', meters: [] }
  // Hooks, MCP servers and the transcript are off: this call only reads the account.
  const r = await cli(
    [
      'claude',
      '-p',
      '/usage',
      '--settings',
      '{"disableAllHooks":true}',
      '--strict-mcp-config',
      '--no-session-persistence'
    ],
    configDir === undefined ? {} : { CLAUDE_CONFIG_DIR: configDir }
  )
  if (r === undefined) return { ...a, problem: 'claude is not on PATH' }
  a.meters = parseClaudeUsage(r.out)
  if (a.meters.length === 0)
    a.problem = `signed out; run: ${loginHint('CLAUDE_CONFIG_DIR', configDir, 'claude auth login')}`
  const ends = /sign-in ends between (\S+) and (\S+)/.exec(r.out)
  if (ends)
    a.note = `sign-in ends from ${ends[1]}; run: ${loginHint('CLAUDE_CONFIG_DIR', configDir, 'claude auth login')}`
  return a
}

/** `Gemini Models\tWeekly Limit Remaining\t100%\t2026-12-22T07:53:02Z` */
export function parseAgyUsage(text: string): Meter[] {
  const out: Meter[] = []
  for (const line of text.split('\n')) {
    const [group, name, left, resets] = line.split('\t').map((c) => c.trim())
    const pct = /^(\d+(?:\.\d+)?)%$/.exec(left ?? '')
    if (!group || !name || !pct) continue
    const window = /week/i.test(name) ? 'week' : /five hour|5/i.test(name) ? '5h' : name
    const label = /^gemini/i.test(group) ? window : `${window} Claude/GPT`
    out.push({ label, leftPct: Number(pct[1]), ...(resets ? { resets } : {}) })
  }
  return out
}

async function agyAccount(login: Login): Promise<Account> {
  const a: Account = { id: login.id, kind: 'subscription', meters: [] }
  const r = await cli(['agy', 'usage'], loginEnv(login))
  if (r === undefined) return { ...a, problem: 'agy is not on PATH' }
  a.meters = parseAgyUsage(r.out)
  if (a.meters.length === 0) a.problem = `no quota shown; run: ${loginHint('HOME', accountHome(login), 'agy login')}`
  return a
}

interface CodexWindow {
  usedPercent?: unknown
  windowDurationMins?: unknown
  resetsAt?: unknown
}

export function parseCodexLimits(result: unknown): Meter[] {
  const limits = (result as { rateLimits?: Record<string, CodexWindow | null> } | undefined)?.rateLimits
  const out: Meter[] = []
  for (const w of [limits?.primary, limits?.secondary]) {
    if (!w || typeof w.usedPercent !== 'number') continue
    const mins = Number(w.windowDurationMins)
    out.push({
      label: mins === 300 ? '5h' : mins === 10080 ? 'week' : `${Math.round(mins / 60)}h`,
      leftPct: Math.max(0, 100 - w.usedPercent),
      ...(typeof w.resetsAt === 'number' ? { resets: new Date(w.resetsAt * 1000).toISOString() } : {})
    })
  }
  return out
}

/** Codex answers over its app-server protocol: initialize, then account/rateLimits/read. */
async function codexAccount(id: string, home?: string): Promise<Account> {
  const a: Account = { id, kind: 'subscription', meters: [] }
  if (!Bun.which('codex', { PATH: process.env.PATH ?? '' })) return { ...a, problem: 'codex is not on PATH' }
  const start = () =>
    Bun.spawn(['codex', 'app-server'], {
      stdin: 'pipe',
      stdout: 'pipe',
      stderr: 'ignore',
      cwd: tmpdir(),
      env: cliEnv({ CODEX_HOME: home ?? join(homeDir(), '.codex') }),
      timeout: CLI_TIMEOUT_MS
    })
  let p: ReturnType<typeof start>
  try {
    p = start()
  } catch {
    return { ...a, problem: 'codex did not start' }
  }
  const send = (o: unknown): void => {
    p.stdin.write(JSON.stringify(o) + '\n')
  }
  try {
    send({
      id: 1,
      method: 'initialize',
      params: { clientInfo: { name: 'fanout-usage', title: 'agent-ops usage', version: '1' } }
    })
    send({ method: 'initialized' })
    send({ id: 2, method: 'account/rateLimits/read' })
    await p.stdin.flush()
    const decoder = new TextDecoder()
    let buf = ''
    read: for await (const chunk of p.stdout) {
      buf += decoder.decode(chunk, { stream: true })
      for (let nl = buf.indexOf('\n'); nl !== -1; nl = buf.indexOf('\n')) {
        const line = buf.slice(0, nl)
        buf = buf.slice(nl + 1)
        let m: { id?: unknown; result?: unknown }
        try {
          m = JSON.parse(line) as typeof m
        } catch {
          continue
        }
        if (m.id !== 2) continue
        a.meters = parseCodexLimits(m.result)
        break read
      }
    }
  } catch {
    // reported as a problem below
  } finally {
    p.kill()
  }
  if (a.meters.length === 0) a.problem = `no quota shown; run: ${loginHint('CODEX_HOME', home, 'codex login')}`
  return a
}

/** What fanout itself spent on one harness since a time, from the ledger: the measured jobs, or undefined when none was. */
export function ledgerSpend(harness: string, sinceMs: number, account?: string): number | undefined {
  let usd = 0
  let measured = false
  let missing = false
  for (const e of readEvents(sinceMs)) {
    if (agentOf(harness) === 'omp' && account && account.endsWith('openai-api') !== String(e.model).startsWith('gpt-'))
      continue
    if (e.event !== 'job_end' || e.harness !== harness) continue
    if (typeof e.cost_usd === 'number') {
      usd += e.cost_usd
      measured = true
    } else missing = true
  }
  return missing && !measured ? undefined : usd
}

function monthStart(now: number): number {
  const d = new Date(now)
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1)
}

/** An account whose provider has no balance API: month spend from the ledger, balance from a credit the user typed in. */
function ledgerAccount(id: string, harness: string, credit: Credit | undefined): Account {
  const a: Account = {
    id,
    kind: 'api',
    meters: [],
    spentUsd: ledgerSpend(harness, monthStart(nowMs()), id),
    source: 'ledger'
  }
  const at = credit ? Date.parse(credit.at) : NaN
  if (credit && Number.isFinite(at)) {
    const spent = ledgerSpend(harness, at, id)
    if (spent !== undefined) a.leftUsd = credit.usd - spent
    a.source = 'ledger+credit'
  } else a.note = `no balance API; set it once: agent-ops usage --credit ${id}=<usd>`
  return a
}

async function getJson(url: string, key: string): Promise<{ status: number; body: unknown } | undefined> {
  try {
    const res = await fetch(url, { headers: { Authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(15000) })
    return { status: res.status, body: await res.json().catch(() => undefined) }
  } catch {
    return undefined
  }
}

function dataOf(body: unknown): Record<string, unknown> {
  const d = (body as { data?: unknown } | undefined)?.data
  return d !== null && typeof d === 'object' ? (d as Record<string, unknown>) : {}
}

async function openRouterAccount(login: Login): Promise<Account> {
  const a: Account = {
    id: login.id === 'openrouter-fanout' ? 'openrouter' : login.id,
    kind: 'api',
    meters: [],
    source: 'provider'
  }
  const key = providerKey('openrouter', login)
  if (key === undefined) return { ...a, problem: 'no key in the proxy config' }
  const base = process.env.FANOUT_OPENROUTER_API ?? 'https://openrouter.ai/api/v1'
  const [info, credits] = await Promise.all([getJson(`${base}/key`, key), getJson(`${base}/credits`, key)])
  if (info === undefined) return { ...a, problem: 'OpenRouter did not answer' }
  if (info.status === 401) return { ...a, problem: 'key refused (401); make a new key at openrouter.ai/keys' }
  const k = dataOf(info.body)
  if (typeof k.usage_monthly === 'number') a.spentUsd = k.usage_monthly
  const c = credits?.status === 200 ? dataOf(credits.body) : {}
  if (typeof c.total_credits === 'number' && typeof c.total_usage === 'number')
    a.leftUsd = c.total_credits - c.total_usage
  else if (typeof k.limit_remaining === 'number') a.leftUsd = k.limit_remaining
  return a
}

async function agentRunAccount(cfg: UsageConfig): Promise<Account | undefined> {
  if (!cfg.agentrun?.bin) return undefined
  const a: Account = {
    id: 'agentrun',
    name: 'AgentRun',
    agent: 'agentrun',
    kind: 'api',
    meters: [],
    source: 'provider'
  }
  const env = cfg.agentrun.config_home ? { XDG_CONFIG_HOME: cfg.agentrun.config_home } : undefined
  const credit = cfg.credits?.agentrun
  const total = async (from?: string): Promise<number | undefined> => {
    const r = await cli([cfg.agentrun!.bin, 'usage', ...(from ? ['--from', from] : [])], env)
    try {
      const t = (JSON.parse(r?.out ?? '') as { total_usd?: unknown }).total_usd
      return typeof t === 'number' ? t : undefined
    } catch {
      return undefined
    }
  }
  const [month, since] = await Promise.all([total(), credit ? total(credit.at) : undefined])
  if (month === undefined) return { ...a, problem: 'no usage shown; sign in again (see the AgentRun doc)' }
  a.spentUsd = month
  if (credit && since !== undefined) {
    a.leftUsd = credit.usd - since
    if (credit.expires) a.note = `credit expires ${credit.expires}`
  }
  return a
}

function creditIdsFor(a: Login): string[] {
  if (a.agent === 'meta' || a.agent === 'river') return [a.id]
  if (a.agent !== 'omp') return []
  return ['anthropic-api', 'openai-api'].map((id) => (a.id === 'omp' ? id : a.id + '-' + id))
}
export function creditIds(): string[] {
  return [...accounts().flatMap(creditIdsFor), 'agentrun']
}

export async function readAccounts(): Promise<Account[]> {
  const cfg = readUsageConfig()
  const jobs: Promise<Account | undefined>[] = []
  const list = accounts()
  // The original board has the main Claude login first, unlike reserve routing.
  const legacy = legacyOrder()
  if (legacy) {
    const order = ['claude', 'claude2', 'codex', 'codex2', 'agy', 'openrouter-fanout', 'meta', 'river', 'omp']
    list.sort((a, b) => order.indexOf(a.id) - order.indexOf(b.id))
  }
  function probe(a: Login, run: () => Promise<Account>) {
    const problem = spendingRefusal(a.id)
    const job: Promise<Account> = problem
      ? Promise.resolve({
          id: a.id,
          kind: a.agent === 'openrouter-fanout' ? 'api' : 'subscription',
          meters: [],
          problem
        })
      : run()
    jobs.push(job.then((r) => ({ ...r, name: a.name ?? a.id, agent: a.agent })))
  }
  for (const a of list) {
    const home = accountHome(a)
    if ((a.id === 'claude2' || a.id === 'codex2') && home && !existsSync(home)) continue
    if (a.agent === 'claude')
      probe(a, () =>
        home
          ? claudeAccount(a.id, a.id === 'claude' && a.home === '~/.claude' ? undefined : home)
          : Promise.resolve({ id: a.id, kind: 'subscription', meters: [], problem: 'set a login home to read quota' })
      )
    if (a.agent === 'codex') probe(a, () => codexAccount(a.id, home))
    if (a.agent === 'agy') probe(a, () => agyAccount(a))
    if (a.agent === 'openrouter-fanout') probe(a, () => openRouterAccount(a))
    if (legacy && a.agent === 'openrouter-fanout') jobs.push(agentRunAccount(cfg))
    if (!legacy && (a.agent === 'modelscope' || a.agent === 'opencode')) {
      jobs.push(
        Promise.resolve({
          id: a.id,
          name: a.name ?? a.id,
          agent: a.agent,
          kind: a.agent === 'opencode' ? 'subscription' : 'api',
          meters: [],
          problem: 'no usage meter available'
        })
      )
    }
    for (const id of creditIdsFor(a)) {
      const provider = id.endsWith('openai-api') ? 'OpenAI API' : 'Anthropic API'
      const name = a.agent === 'omp' ? (a.id === 'omp' ? provider : `${a.name ?? a.id} ${provider}`) : (a.name ?? a.id)
      jobs.push(Promise.resolve({ ...ledgerAccount(id, a.id, cfg.credits?.[id]), name, agent: a.agent }))
    }
  }
  if (!legacy) jobs.push(agentRunAccount(cfg))
  // One broken CLI must not hide the other accounts.
  const done = await Promise.allSettled(jobs)
  return done.flatMap((r) => (r.status === 'fulfilled' && r.value !== undefined ? [r.value] : []))
}

/** The tightest window decides how much of a subscription is usable now. */
export function headroom(a: Account): number | undefined {
  // Per-family windows (one model, or agy's Claude/GPT group) do not limit the whole account.
  const main = a.meters.filter((m) => m.label === '5h' || m.label === 'week')
  return main.length === 0 ? undefined : Math.min(...main.map((m) => m.leftPct))
}

/** Append one snapshot per account, so `left` can be charted over time with DuckDB. Never breaks the caller. */
export function recordUsage(accounts: Account[]): void {
  try {
    const dir = join(dataDir(), 'usage')
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    const ts = nowIso()
    const lines = accounts.map((a) => JSON.stringify({ v: 1, ts, ...a }))
    appendFileSync(join(dir, `${ts.slice(0, 7)}.jsonl`), lines.join('\n') + '\n', { mode: 0o600 })
  } catch {
    // history is optional
  }
}
