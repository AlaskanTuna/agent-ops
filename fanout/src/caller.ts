export interface Caller {
  caller: string
  session?: string
  /** The herdr desktop terminal the caller runs in (HC_TERMINAL_ID, for example `t1`). */
  terminal?: string
}

// herdr-core hands each app terminal a short id such as t1. Anything else is not one,
// and it ends up in a ledger line, so it is dropped rather than recorded.
//
// Rule: events made in an upkeep context (smoke tests, probes, the `upkeep` step events)
// never carry `terminal`, even for a manual `fanout upkeep` typed inside a pane. No pane
// started that work. runUpkeepContext and the lazy spawn drop HC_TERMINAL_ID, and the step
// events in upkeep/index.ts and upkeep/doctor.ts copy `session` but deliberately not `terminal`.
const TERMINAL_ID = /^[A-Za-z0-9_-]{1,64}$/

function terminalOf(env: NodeJS.ProcessEnv): { terminal?: string } {
  const id = env.HC_TERMINAL_ID
  return id !== undefined && TERMINAL_ID.test(id) ? { terminal: id } : {}
}

export function detectCaller(env: NodeJS.ProcessEnv = process.env): Caller {
  return { ...detectHarness(env), ...terminalOf(env) }
}

function detectHarness(env: NodeJS.ProcessEnv): Caller {
  if (env.FANOUT_CALLER) {
    const out: Caller = { caller: env.FANOUT_CALLER }
    if (env.FANOUT_SESSION) out.session = env.FANOUT_SESSION
    return out
  }
  if (env.CLAUDECODE === '1') {
    const out: Caller = { caller: 'claude-code' }
    if (env.CLAUDE_CODE_SESSION_ID) out.session = env.CLAUDE_CODE_SESSION_ID
    return out
  }
  if (env.CODEX_THREAD_ID || env.CODEX_SANDBOX || env.CODEX_CI) return { caller: 'codex' }
  if (env.GEMINI_CLI === '1') return { caller: 'gemini' }
  if (env.OPENCODE === '1') return { caller: 'opencode' }
  for (const k of Object.keys(env)) {
    if (k.startsWith('ANTIGRAVITY_')) return { caller: 'antigravity' }
  }
  for (const k of Object.keys(env)) {
    if (k.startsWith('COPILOT_')) return { caller: 'copilot' }
  }
  return { caller: 'unknown' }
}
