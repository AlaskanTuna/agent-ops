import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { homeDir } from '../paths'
import type { Classified, RunOutput } from './types'
import { ClaudeCliAdapter, type ClaudeCliConfig } from './claude-cli'
import { classify as baseClassify, type Rule } from '../classify'

import claude2Json from '../../patterns/claude2.json'

function claude2Rules(): Rule[] {
  try {
    const rules = (claude2Json as { rules: Rule[] }).rules
    return Array.isArray(rules) ? rules : []
  } catch {
    return []
  }
}

// The token travels in the process, never through a shell: read the environment
// first, else parse (not source) the FANOUT_SECRETS file.
export function readClaude2Token(): string | undefined {
  const fromEnv = process.env.CLAUDE2_OAUTH_TOKEN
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
    if (!m || m[1] !== 'CLAUDE2_OAUTH_TOKEN') continue
    let v = m[2]
    if (v.length >= 2 && ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'")))) {
      v = v.slice(1, -1)
    }
    if (v !== '') return v
  }
  return undefined
}

const claude2Config: ClaudeCliConfig = {
  name: 'claude2',
  baseUrl: () => '',
  token: readClaude2Token,
  missingKeyNote:
    'no CLAUDE2_OAUTH_TOKEN on file; the user runs `claude2 setup-token` and adds it in their own terminal, never in the chat',
  defaults: { timeoutS: 1500, maxTurns: 120 },
  billing: 'subscription',
  // Its own empty dir: none of the user's hooks, plugins or CLAUDE.md ride along.
  configDir: '.claude2-fanout',
  oauth: true
}

/**
 * The second Claude account: `claude -p` on the account's subscription through
 * a long-lived `claude setup-token` token. Its name is its own cooldown and
 * ledger key; a usage limit cools the whole account.
 */
export class Claude2Adapter extends ClaudeCliAdapter {
  constructor() {
    super(claude2Config, claude2Rules())
  }

  override classify(r: RunOutput, nowMs: number): Classified {
    // A subscription limit can arrive as HTTP 429; it is the account's quota,
    // not a per-model rate limit, so the usage-limit rule is checked first.
    if (!r.timedOut && r.exit !== 0) {
      const c = baseClassify(this, r, nowMs)
      if (c.pattern === 'claude2-usage-limit') return c
    }
    return super.classify(r, nowMs)
  }
}
