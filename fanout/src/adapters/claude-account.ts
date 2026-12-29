import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { homeDir } from '../paths'
import type { Classified, RunOutput } from './types'
import { ClaudeCliAdapter } from './claude-cli'
import { classify as baseClassify, type Rule } from '../classify'

export interface ClaudeAccount {
  /** Harness name; also the cooldown and ledger key. */
  name: string
  /** Variable that holds the account's `claude setup-token` token. */
  tokenVar: string
  /** Command the user runs, signed in to this account, to get the token. */
  setupCommand: string
  /** Its own empty dir: none of the user's hooks, plugins or CLAUDE.md ride along. */
  configDir: string
  patterns: { rules: Rule[] }
}

// The token travels in the process, never through a shell: read the environment
// first, else parse (not source) the FANOUT_SECRETS file.
function readToken(name: string): string | undefined {
  const fromEnv = process.env[name]
  if (fromEnv !== undefined && fromEnv !== '') return fromEnv
  const file = process.env.FANOUT_SECRETS ?? join(homeDir(), '.config', 'tolong', 'secrets.env')
  let text: string
  try {
    text = readFileSync(file, 'utf8')
  } catch {
    return undefined
  }
  for (const line of text.split('\n')) {
    const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/.exec(line)
    if (!m || m[1] !== name) continue
    let v = m[2]
    if (v.length >= 2 && ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'")))) {
      v = v.slice(1, -1)
    }
    if (v !== '') return v
  }
  return undefined
}

/**
 * A Claude subscription account: `claude -p` through a long-lived
 * `claude setup-token` token. Each account has its own name, so its cooldown
 * and ledger are its own; a usage limit cools the whole account.
 */
export class ClaudeAccountAdapter extends ClaudeCliAdapter {
  constructor(account: ClaudeAccount) {
    super(
      {
        name: account.name,
        baseUrl: () => '',
        token: () => readToken(account.tokenVar),
        missingKeyNote: `no ${account.tokenVar} on file; the user runs \`${account.setupCommand}\` and adds it in their own terminal, never in the chat`,
        defaults: { timeoutS: 1500, maxTurns: 120 },
        billing: 'subscription',
        configDir: account.configDir,
        oauth: true
      },
      account.patterns.rules
    )
  }

  override classify(r: RunOutput, nowMs: number): Classified {
    // A subscription limit can arrive as HTTP 429; it is the account's quota,
    // not a per-model rate limit, so the usage-limit rule is checked first.
    if (!r.timedOut && r.exit !== 0) {
      const c = baseClassify(this, r, nowMs)
      if (c.pattern === `${this.name}-usage-limit`) return c
    }
    return super.classify(r, nowMs)
  }
}
