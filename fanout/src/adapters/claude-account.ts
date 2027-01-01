import { secret } from '../accounts'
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
        token: () => secret(account.tokenVar),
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
      if (c.outcome === 'quota_exhausted' && c.scope === 'account') return c
    }
    return super.classify(r, nowMs)
  }
}
