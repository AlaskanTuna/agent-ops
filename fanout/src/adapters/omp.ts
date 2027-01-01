import { builtinAccount, secret, type Account } from '../accounts'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Adapter, BuildInput, BuiltCommand, Classified, ModelInfo, Preflight, RunOutput, Usage } from './types'
import { SkipCandidate } from './types'
import { classify as classifyOut } from '../classify'
import type { Rule } from '../classify'
import { dataDir, homeDir } from '../paths'
import { proxyDir } from './proxy'
import { loadCatalog } from '../catalog'

import ompJson from '../../patterns/omp.json'

// The worker gets its own OMP agent directory: the built-in API
// providers, and none of the user's Claude Code plugins, MCP servers, global
// CLAUDE.md, skills or extensions. A project's own AGENTS.md and CLAUDE.md
// still load. The bundled catalog prices Fable 5.2 at Fable 5.1 rates, so the
// Anthropic pricing page values are set here.
const AGENT_CONFIG = `enabledProviders:
  - anthropic
  - openai
disabledProviders: [claude, claude-plugins, omp-plugins, agent-plugins, mcp-json, vscode, cursor, windsurf, cline, codex, gemini, opencode, github, ssh-json]
`
const AGENT_MODELS = `providers:
  anthropic:
    modelOverrides:
      claude-fable-5-2:
        cost: { input: 8, output: 40, cacheRead: 0.2, cacheWrite: 10 }
      claude-haiku-5-5:
        contextWindow: 1000000
`

const FAMILY = /^claude-(fable|opus|sonnet|haiku)-(\d+)(?:-(\d+))?$/

function versionOf(id: string): number {
  const m = FAMILY.exec(id)
  return m ? Number(m[2]) * 1000 + Number(m[3] ?? 0) : -1
}

/** The Console key CLIProxyAPI holds (first claude-api-key entry); one source for every client. */
export function anthropicKey(a?: Account): string | undefined {
  if (a?.token) return secret(a.token)
  try {
    const raw = Bun.YAML.parse(readFileSync(join(proxyDir(a), 'config.yaml'), 'utf8')) as Record<string, unknown>
    const list = raw['claude-api-key']
    if (!Array.isArray(list)) return undefined
    for (const e of list) {
      const k = typeof e === 'object' && e !== null ? (e as Record<string, unknown>)['api-key'] : undefined
      if (typeof k === 'string' && k.startsWith('sk-ant-')) return k
    }
    return undefined
  } catch {
    return undefined
  }
}

export function ompAgentDir(id = 'omp'): string {
  const dir = id === 'omp' ? join(dataDir(), 'omp-agent') : join(dataDir(), 'workers', id)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  writeFileSync(join(dir, 'config.yml'), AGENT_CONFIG, { mode: 0o600 })
  writeFileSync(join(dir, 'models.yml'), AGENT_MODELS, { mode: 0o600 })
  return dir
}

function openaiKey(a: Account): string | undefined {
  return a.id === 'omp' && !a.token ? secret('OPENAI_API_KEY') : undefined
}

function ompEnv(a: Account): Record<string, string> {
  return { PI_CODING_AGENT_DIR: ompAgentDir(a.id), PI_NO_TITLE: '1' }
}

function catalogEnv(a: Account): Record<string, string> | undefined {
  const anthropic = anthropicKey(a)
  const openai = openaiKey(a)
  if (!anthropic && !openai) return undefined
  return {
    ...ompEnv(a),
    PATH: process.env.PATH ?? '',
    HOME: homeDir(),
    ...(anthropic ? { ANTHROPIC_API_KEY: anthropic } : {}),
    ...(openai ? { OPENAI_API_KEY: openai } : {})
  }
}

export class OmpAdapter implements Adapter {
  readonly name: string
  constructor(private account = builtinAccount('omp')) {
    this.name = account.id
  }
  readonly envAllow: string[] = []
  readonly rules: Rule[] = (ompJson as { rules: Rule[] }).rules

  build(i: BuildInput): BuiltCommand {
    const provider = i.model.startsWith('gpt-') ? 'openai' : 'anthropic'
    if (provider === 'anthropic' && !FAMILY.test(i.model)) throw new SkipCandidate('omp: unknown model family')
    if (
      !loadCatalog().rows.some((row) => row.harness === this.name && row.model === i.model && row.status === 'active')
    )
      throw new SkipCandidate('omp: model is not active in the local catalog')
    const key = provider === 'openai' ? openaiKey(this.account) : anthropicKey(this.account)
    if (!key) throw new SkipCandidate(`omp: missing ${provider} API key`)
    const env = ompEnv(this.account)
    env[provider === 'openai' ? 'OPENAI_API_KEY' : 'ANTHROPIC_API_KEY'] = key
    const argv = ['omp', '-p', '--mode', 'json', '--model', `${provider}/${i.model}`]
    if (i.effort) argv.push('--thinking', i.effort)
    argv.push(
      '--no-session',
      '--no-title',
      '--approval-mode',
      'yolo',
      '--no-skills',
      '--no-rules',
      '--no-extensions',
      '--no-lsp',
      '--cwd',
      i.cwd
    )
    // Stop a little before fanout's own timeout so OMP ends the turn cleanly.
    if (i.timeoutS > 60) argv.push('--max-time', String(i.timeoutS - 30))
    // A non-TTY stdin is read to EOF as the prompt.
    return { argv, cwd: i.cwd, env, stdinPath: i.briefPath, secrets: [key] }
  }

  classify(r: RunOutput, nowMs: number): Classified {
    return classifyOut(this, r, nowMs)
  }

  usage(stdout: string): Usage | undefined {
    let tokensIn = 0
    let tokensOut = 0
    let tokensCached = 0
    let costUsd: number | undefined = 0
    let seen = false
    for (const line of stdout.split('\n')) {
      if (!line.startsWith('{')) continue
      let ev: { type?: unknown; message?: { role?: unknown; usage?: Record<string, unknown> } }
      try {
        ev = JSON.parse(line)
      } catch {
        continue
      }
      if (ev.type !== 'message_end' || ev.message?.role !== 'assistant') continue
      const u = ev.message.usage
      if (!u || !['input', 'output', 'cacheWrite', 'cacheRead'].some((k) => typeof u[k] === 'number')) {
        costUsd = undefined
        continue
      }
      const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0)
      seen = true
      tokensIn += num(u.input) + num(u.cacheWrite)
      tokensCached += num(u.cacheRead)
      tokensOut += num(u.output)
      const total = (u.cost as Record<string, unknown> | undefined)?.total
      if (typeof total !== 'number' || !Number.isFinite(total)) costUsd = undefined
      else if (costUsd !== undefined) costUsd += total
    }
    return seen ? { tokensIn, tokensOut, tokensCached, costUsd } : undefined
  }

  async listModels(): Promise<ModelInfo[]> {
    const env = catalogEnv(this.account)
    if (!env) return []
    const p = Bun.spawnSync(['omp', 'models', '--json'], {
      stdout: 'pipe',
      stderr: 'ignore',
      env
    })
    if (p.exitCode !== 0) return []
    try {
      const parsed = JSON.parse(p.stdout.toString()) as { models?: Record<string, unknown>[] }
      // Anthropic keeps older snapshots live, so list only the newest of each
      // family plus any model the catalog already names.
      const known = new Set(
        loadCatalog(true)
          .rows.filter((r) => r.harness === this.name || r.harness === this.account.agent)
          .map((r) => r.model)
      )
      const newest = new Map<string, string>()
      for (const m of parsed.models ?? []) {
        if (m.provider !== 'anthropic' || typeof m.id !== 'string') continue
        const fam = FAMILY.exec(m.id)
        if (!fam || Number(fam[2]) < 5) continue
        const prev = newest.get(fam[1])
        if (!prev || versionOf(m.id) > versionOf(prev)) newest.set(fam[1], m.id)
      }
      const keep = new Set([...newest.values(), ...known])
      const out: ModelInfo[] = []
      for (const m of parsed.models ?? []) {
        if (typeof m.id !== 'string') continue
        if (m.provider === 'openai') {
          if (!env.OPENAI_API_KEY || !m.id.startsWith('gpt-') || !known.has(m.id)) continue
        } else if (m.provider !== 'anthropic' || !env.ANTHROPIC_API_KEY || !keep.has(m.id)) continue
        const cost = (m.cost ?? {}) as Record<string, unknown>
        const price = (v: unknown): number | undefined => (typeof v === 'number' ? v : undefined)
        out.push({
          model: m.id,
          billing: 'paid',
          priceIn: price(cost.input),
          priceCached: price(cost.cacheRead),
          priceOut: price(cost.output)
        })
      }
      return out
    } catch {
      return []
    }
  }

  async preflight(o?: { quick?: boolean }): Promise<Preflight> {
    if (!Bun.which('omp')) return { ok: false, outcome: 'model_unavailable', detail: 'omp not found on PATH' }
    const env = catalogEnv(this.account)
    if (!env) return { ok: false, outcome: 'auth_error', detail: 'no Anthropic or OpenAI API key' }
    if (o?.quick) return { ok: true }
    const p = Bun.spawnSync(['omp', 'models', '--json'], {
      stdout: 'ignore',
      stderr: 'ignore',
      env
    })
    if (p.exitCode === 0) return { ok: true }
    return { ok: false, outcome: 'model_unavailable', detail: 'omp models did not exit 0' }
  }
}
