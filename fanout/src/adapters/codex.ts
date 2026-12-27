import { existsSync } from 'node:fs'
import { join } from 'node:path'
import type { Adapter, BuildInput, BuiltCommand, Classified, ModelInfo, Preflight, RunOutput, Usage } from './types'
import { classify as sharedClassify, type Rule } from '../classify'
import { orderEfforts } from '../effort'
import { homeDir } from '../paths'
import { siblingHome } from './siblings'

import codexJson from '../../patterns/codex.json'

// No remaining-quota command is known for codex: `codex login status` reports
// auth state only (noted 2026-11-15; revisit if a quota command appears).

function codexRules(): Rule[] {
  try {
    const rules = (codexJson as { rules: Rule[] }).rules
    return Array.isArray(rules) ? rules : []
  } catch {
    return []
  }
}

export class CodexAdapter implements Adapter {
  readonly name: string = 'codex'
  readonly envAllow = ['CODEX_HOME']
  readonly rules: Rule[] = codexRules()

  build(i: BuildInput): BuiltCommand {
    const argv = ['codex', 'exec', '-C', i.cwd, '-m', i.model]
    if (i.effort) argv.push('-c', `model_reasoning_effort=${i.effort}`)
    // A login shell reads ~/.profile and ~/.bashrc, which can export API keys the
    // worker env leaves out on purpose; one worker printed them into its log.
    // SHLVL (in env below) matters too: bash also reads ~/.bashrc when stdin is a
    // socket and SHLVL is unset, which is how codex runs commands.
    argv.push('-c', 'allow_login_shell=false')
    // Smoke runs in a plain directory, not a git repo; codex refuses those without this.
    argv.push('--ignore-user-config', '--ignore-rules', '--ephemeral', '--skip-git-repo-check')
    if (i.bypass) argv.push('--dangerously-bypass-approvals-and-sandbox')
    else argv.push('--sandbox', 'workspace-write')
    const reportPath = join(i.outDir, `${i.job}.report.md`)
    argv.push('--json', '--output-last-message', reportPath, '-')
    return {
      argv,
      cwd: i.cwd,
      env: { SHLVL: '1', ...this.accountEnv() },
      stdinPath: i.briefPath,
      secrets: [],
      reportPath
    }
  }

  /** Env that selects the account; a nested caller may belong to another account. */
  protected accountEnv(): Record<string, string> {
    return { CODEX_HOME: join(homeDir(), '.codex') }
  }

  /** Why the account cannot run, or undefined when it can. */
  protected unavailable(): string | undefined {
    return undefined
  }

  private spawnEnv(): Record<string, string | undefined> {
    return { ...process.env, ...this.accountEnv() }
  }

  classify(r: RunOutput, nowMs: number): Classified {
    return sharedClassify(this, r, nowMs)
  }

  usage(stdout: string): Usage | undefined {
    let input = 0
    let cached = 0
    let out = 0
    let seen = false
    for (const line of stdout.split('\n')) {
      const t = line.trim()
      if (!t.startsWith('{')) continue
      try {
        const o = JSON.parse(t) as {
          usage?: { input_tokens?: unknown; cached_input_tokens?: unknown; output_tokens?: unknown }
        }
        const u = o?.usage
        if (typeof u?.input_tokens === 'number' && typeof u?.output_tokens === 'number') {
          input += u.input_tokens
          if (typeof u.cached_input_tokens === 'number') cached += u.cached_input_tokens
          out += u.output_tokens
          seen = true
        }
      } catch {
        // not a worker JSONL line; skip
      }
    }
    if (!seen) return undefined
    return { tokensIn: Math.max(0, input - cached), tokensOut: out, tokensCached: cached }
  }

  async listModels(): Promise<ModelInfo[]> {
    const p = Bun.spawnSync(['codex', 'debug', 'models'], { stdout: 'pipe', stderr: 'ignore', env: this.spawnEnv() })
    if (p.exitCode !== 0) return []
    try {
      const parsed = JSON.parse(p.stdout.toString()) as {
        models?: { slug?: unknown; supported_reasoning_levels?: unknown }[]
      }
      if (!Array.isArray(parsed.models)) return []
      const out: ModelInfo[] = []
      for (const m of parsed.models) {
        if (typeof m?.slug !== 'string' || !m.slug) continue
        const levels = Array.isArray(m.supported_reasoning_levels)
          ? m.supported_reasoning_levels
              .map((l: { effort?: unknown } | null) => l?.effort)
              .filter((e): e is string => typeof e === 'string' && e !== '')
          : []
        out.push({
          model: m.slug,
          billing: 'subscription',
          ...(levels.length > 0 ? { effortsSupported: orderEfforts([...new Set(levels)]) } : {})
        })
      }
      return out
    } catch {
      return []
    }
  }

  async preflight(o?: { quick?: boolean }): Promise<Preflight> {
    const missing = this.unavailable()
    if (missing) return { ok: false, outcome: 'model_unavailable', detail: missing }
    if (!Bun.which('codex')) return { ok: false, outcome: 'model_unavailable', detail: 'codex not found on PATH' }
    if (o?.quick) return { ok: true }
    const p = Bun.spawnSync(['codex', 'login', 'status'], { stdout: 'ignore', stderr: 'pipe', env: this.spawnEnv() })
    if (p.exitCode === 0) return { ok: true }
    return { ok: false, outcome: 'auth_error', detail: 'codex login status failed' }
  }
}

/**
 * The second Codex account: the same `codex` binary with CODEX_HOME forced to
 * ~/.codex-2. Its name is its own cooldown and ledger key, so a quota on one
 * account never cools the other. Unavailable until ~/.codex-2 exists.
 */
export class Codex2Adapter extends CodexAdapter {
  readonly name: string = 'codex2'

  protected accountEnv(): Record<string, string> {
    const home = siblingHome(this.name)
    return home ? { CODEX_HOME: home } : {}
  }

  protected unavailable(): string | undefined {
    const home = siblingHome(this.name)
    return home !== undefined && !existsSync(home) ? `${home} not found` : undefined
  }
}
