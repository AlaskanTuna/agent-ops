import { spawn } from 'node:child_process'
import { appendFileSync, existsSync, statSync } from 'node:fs'
import { nowMs } from '../clock'
import { appDir, dataDir, usingFallbackDir } from '../paths'
import { selfArgv } from '../self'
import { readStatusJson } from './index'
import { upkeepLockLive } from './lock'

const DAY_MS = 24 * 3600 * 1000
const HOUR_MS = 3600 * 1000

function olderThan(value: unknown, ageMs: number, now: number): boolean {
  if (typeof value !== 'string') return true
  const ms = Date.parse(value)
  if (Number.isNaN(ms)) return true
  return now - ms > ageMs
}

/**
 * Start `upkeep --lazy` detached when the last success is over 24 h old.
 * Never throws and never waits. Test seam: FANOUT_LAZY_LOG appends instead
 * of spawning.
 */
export async function maybeLazyUpkeep(updateOnly = false): Promise<void> {
  try {
    if (process.env.FANOUT_NO_LAZY === '1') return
    const app = appDir()
    // Covers a missing or stopped timer. The timer's own checks touch the same file.
    if (existsSync(app + '/update.sh')) {
      const age = existsSync(app + '/daily') ? Date.now() - statSync(app + '/daily').mtimeMs : DAY_MS
      if (age < 0 || age >= DAY_MS)
        spawn('sh', [app + '/update.sh', 'daily'], { detached: true, stdio: 'ignore' }).unref()
    }
    if (updateOnly || usingFallbackDir()) return
    void dataDir()
    const st = readStatusJson()
    const now = nowMs()
    let args = ['upkeep', '--lazy']
    if (st !== undefined && !olderThan(st.last_upkeep_ok, DAY_MS, now)) {
      // The daily run is done; housekeeping still runs hourly while fanout is
      // in use, so finished worktrees shed their dependencies within hours.
      if (!olderThan(st.last_housekeeping, HOUR_MS, now)) return
      args = ['upkeep', '--only', 'housekeeping']
    } else if (st !== undefined && !olderThan(st.last_upkeep_attempt, HOUR_MS, now)) return
    if (upkeepLockLive()) return
    const log = process.env.FANOUT_LAZY_LOG
    if (log) {
      appendFileSync(log, `spawn ${args.join(' ')}\n`)
      return
    }
    const [exe, ...argv] = selfArgv(args)
    // Upkeep is a new top-level chain: a nested caller must not mark it nested,
    // and the pane that happened to trigger it is not the pane of its jobs.
    const { FANOUT_DEPTH: _depth, HC_TERMINAL_ID: _terminal, ...env } = process.env
    void _depth
    void _terminal
    const child = spawn(exe, argv, {
      env: { ...env },
      detached: true,
      stdio: 'ignore'
    })
    if (child.unref) child.unref()
  } catch {
    // the lazy trigger never breaks a command
  }
}
