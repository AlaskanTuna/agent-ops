import {
  closeSync,
  existsSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync
} from 'node:fs'
import { join } from 'node:path'
import { LEDGER_WINDOW_MS, nowIso, nowMs } from '../clock'
import { readEvents } from '../events'
import { dataDir } from '../paths'
import { reapStaleLeases } from '../reaper'
import { leasePath } from '../lease'
import { gitCommonDir, knownRepos } from '../repos'
import { ulidMs } from '../ulid'
import { registerStep } from './index'

const DAY_MS = 24 * 3600 * 1000
const STRIP_AFTER_MS = 2 * 3600 * 1000
const REMOVE_AFTER_MS = 3 * DAY_MS

const REPAIR_QUIET_MS = 60 * 1000
// One runaway worker log can reach hundreds of MB; a day later only its end matters.
const LOG_TRIM_BYTES = 20 * 1024 * 1024
const LOG_KEEP_BYTES = 1024 * 1024

function parses(text: string): boolean {
  try {
    JSON.parse(text)
    return true
  } catch {
    return false
  }
}

/**
 * Remove lines that are not JSON (a run of NUL bytes left by a crash, a torn
 * write) from the month files. The removed bytes go to `<file>.corrupt-<ts>`
 * first. A line with NULs in front of a valid event keeps the event. A file
 * written to in the last minute, or changed while repairing, is left alone:
 * the rewrite would drop a concurrent append. Returns the lines removed.
 */
function repairLedger(now: number): number {
  const dir = join(dataDir(), 'events')
  let files: string[] = []
  try {
    files = readdirSync(dir).filter((f) => f.endsWith('.jsonl'))
  } catch {
    return 0
  }
  let removed = 0
  for (const f of files) {
    const path = join(dir, f)
    try {
      const before = statSync(path)
      if (now - before.mtimeMs < REPAIR_QUIET_MS) continue
      const data = readFileSync(path)
      const kept: Buffer[] = []
      const dropped: Buffer[] = []
      let start = 0
      while (start < data.length) {
        const nl = data.indexOf(0x0a, start)
        const end = nl === -1 ? data.length : nl
        const line = data.subarray(start, end)
        const hasNewline = nl !== -1
        start = end + 1
        const text = line.toString('utf8')
        if (text.trim() === '' || parses(text)) {
          kept.push(line)
          continue
        }
        const stripped = text.replaceAll('\0', '')
        // an unterminated last line may still be an append in flight: keep it
        if (!hasNewline) {
          kept.push(line)
          continue
        }
        dropped.push(Buffer.from(data.subarray(end - line.length, end + 1)))
        if (stripped.trim() !== '' && parses(stripped)) kept.push(Buffer.from(stripped, 'utf8'))
        removed += 1
      }
      if (dropped.length === 0) continue
      const stamp = new Date(now)
        .toISOString()
        .replace(/[-:]/g, '')
        .replace(/\.\d+Z$/, 'Z')
      writeFileSync(`${path}.corrupt-${stamp}`, Buffer.concat(dropped), { mode: 0o600 })
      const out = Buffer.concat(
        kept.map((l, i) =>
          i === kept.length - 1 && !data.subarray(-1).equals(Buffer.from('\n'))
            ? l
            : Buffer.concat([l, Buffer.from('\n')])
        )
      )
      const tmp = `${path}.repair-${process.pid}`
      writeFileSync(tmp, out, { mode: 0o600 })
      const after = statSync(path)
      if (after.size !== before.size || after.mtimeMs !== before.mtimeMs) {
        unlinkSync(tmp)
        continue
      }
      renameSync(tmp, path)
    } catch {
      // one unreadable month file never stops housekeeping
    }
  }
  return removed
}

/** End time and root of every job in the ledger window, by job id. */
function jobEnds(): { at: Map<string, number>; roots: Map<string, string> } {
  const at = new Map<string, number>()
  const roots = new Map<string, string>()
  for (const e of readEvents(nowMs() - LEDGER_WINDOW_MS)) {
    if (typeof e.job !== 'string') continue
    if (e.event === 'job_start') roots.set(e.job, String(e.root ?? e.job))
    if (e.event === 'job_end') {
      const t = Date.parse(String(e.ts))
      if (Number.isFinite(t)) at.set(e.job, t)
    }
  }
  return { at, roots }
}

/** Remove git-ignored files from a worktree; true when anything was removed. */
function stripIgnored(path: string): boolean {
  if (!existsSync(join(path, '.git'))) return false
  const dry = Bun.spawnSync(['git', '-C', path, 'clean', '-ndX'], { stdout: 'pipe', stderr: 'ignore' })
  if (dry.exitCode !== 0 || dry.stdout.toString().trim() === '') return false
  const p = Bun.spawnSync(['git', '-C', path, 'clean', '-fdXq'], { stdout: 'ignore', stderr: 'ignore' })
  return p.exitCode === 0
}

function mtimeOf(path: string): number | undefined {
  try {
    return statSync(path).mtimeMs
  } catch {
    return undefined
  }
}

function olderThan(path: string, ageMs: number, now: number): boolean {
  const mtime = mtimeOf(path)
  if (mtime === undefined) return false
  return now - mtime > ageMs
}

function removeWorktree(path: string, top: string | undefined): boolean {
  if (top !== undefined) {
    try {
      const p = Bun.spawnSync(['git', '-C', top, 'worktree', 'remove', '--force', path], {
        stdout: 'ignore',
        stderr: 'ignore'
      })
      if (p.exitCode === 0) return true
      Bun.spawnSync(['git', '-C', top, 'worktree', 'prune'], { stdout: 'ignore', stderr: 'ignore' })
    } catch {
      // fall through to deleting the folder
    }
  }
  try {
    rmSync(path, { recursive: true, force: true })
    return true
  } catch {
    return false
  }
}

function jobRoot(job: string): string | undefined {
  const events = readEvents(nowMs() - LEDGER_WINDOW_MS)
  const start = events.find((e) => e.event === 'job_start' && e.job === job)
  if (!start) return undefined
  return String(start.root ?? start.job)
}

function topOf(path: string): string | undefined {
  try {
    return readFileSync(`${path}.fanout-repo`, 'utf8').trim() || undefined
  } catch {
    return undefined
  }
}

function deleteRef(top: string, root: string): void {
  try {
    Bun.spawnSync(['git', '-C', top, 'update-ref', '-d', `refs/fanout/${root}`], {
      stdout: 'ignore',
      stderr: 'ignore'
    })
  } catch {
    // ref cleanup never breaks housekeeping
  }
}

function cleanDir(dir: string, ageMs: number, now: number, recursive: boolean): number {
  let removed = 0
  let entries: string[] = []
  try {
    entries = readdirSync(dir)
  } catch {
    return 0
  }
  for (const e of entries) {
    const path = join(dir, e)
    if (!olderThan(path, ageMs, now)) continue
    try {
      if (recursive) rmSync(path, { recursive: true, force: true })
      else unlinkSync(path)
      removed += 1
    } catch {
      // one bad entry never stops the sweep
    }
  }
  return removed
}

/** Cut every log over 20 MB that is at least a day old down to its last 1 MB. */
function trimLogs(now: number): number {
  const dir = join(dataDir(), 'logs')
  let trimmed = 0
  let entries: string[] = []
  try {
    entries = readdirSync(dir)
  } catch {
    return 0
  }
  for (const e of entries) {
    const path = join(dir, e)
    try {
      const st = statSync(path)
      if (!st.isFile() || st.size <= LOG_TRIM_BYTES || now - st.mtimeMs < DAY_MS) continue
      const tail = Buffer.alloc(LOG_KEEP_BYTES)
      const fd = openSync(path, 'r')
      try {
        readSync(fd, tail, 0, LOG_KEEP_BYTES, st.size - LOG_KEEP_BYTES)
      } finally {
        closeSync(fd)
      }
      // start at a line boundary so every kept line still parses
      const nl = tail.indexOf(0x0a)
      const tmp = `${path}.trim-${process.pid}`
      writeFileSync(tmp, nl === -1 ? tail : tail.subarray(nl + 1), { mode: 0o600 })
      renameSync(tmp, path)
      trimmed += 1
    } catch {
      // one bad log never stops the sweep
    }
  }
  return trimmed
}

/** Remove `<worktree>.fanout-repo` markers whose worktree is gone. */
function sweepMarkers(wtDir: string): number {
  let removed = 0
  let entries: string[] = []
  try {
    entries = readdirSync(wtDir)
  } catch {
    return 0
  }
  for (const e of entries) {
    if (!e.endsWith('.fanout-repo')) continue
    if (existsSync(join(wtDir, e.slice(0, -'.fanout-repo'.length)))) continue
    try {
      unlinkSync(join(wtDir, e))
      removed += 1
    } catch {
      // retried at the next upkeep
    }
  }
  return removed
}

/**
 * Delete refs/fanout/<root> in every known repo once the chain has no lease, no
 * worktree and is past the worktree age. The per-worktree cleanup misses a ref
 * when the folder it was dispatched from is gone, and a ref that points at a
 * missing object makes `git fetch` fail in the user's repo.
 */
function sweepRefs(gitDirs: string[], kept: Set<string>, now: number): number {
  let removed = 0
  for (const gitDir of gitDirs) {
    const names = new Set<string>()
    const list = Bun.spawnSync(['git', '--git-dir', gitDir, 'for-each-ref', '--format=%(refname)', 'refs/fanout'], {
      stdout: 'pipe',
      stderr: 'ignore'
    })
    for (const l of list.stdout.toString().split('\n')) if (l.startsWith('refs/fanout/')) names.add(l.slice(12))
    const loose = join(gitDir, 'refs', 'fanout')
    try {
      for (const f of readdirSync(loose)) names.add(f)
    } catch {
      // no loose refs
    }
    for (const root of names) {
      const born = ulidMs(root)
      if (born === undefined || now - born <= REMOVE_AFTER_MS) continue
      if (kept.has(root) || existsSync(leasePath(root))) continue
      const p = Bun.spawnSync(['git', '--git-dir', gitDir, 'update-ref', '-d', `refs/fanout/${root}`], {
        stdout: 'ignore',
        stderr: 'ignore'
      })
      try {
        // git refuses to delete a ref it cannot read, so remove that file directly
        if (p.exitCode !== 0) unlinkSync(join(loose, root))
        removed += 1
      } catch {
        // retried at the next upkeep
      }
    }
    Bun.spawnSync(['git', '--git-dir', gitDir, 'worktree', 'prune'], { stdout: 'ignore', stderr: 'ignore' })
  }
  return removed
}

export async function runHousekeeping(): Promise<string> {
  const now = nowMs()
  const runDir = join(dataDir(), 'run')
  let before: string[] = []
  try {
    before = readdirSync(runDir).filter((f) => f.endsWith('.lease'))
  } catch {
    before = []
  }
  await reapStaleLeases()
  let after: string[] = []
  try {
    after = readdirSync(runDir).filter((f) => f.endsWith('.lease'))
  } catch {
    after = []
  }
  const leases = before.length - after.length

  let worktrees = 0
  const wtDir = join(dataDir(), 'worktrees')
  let entries: string[] = []
  try {
    entries = readdirSync(wtDir)
  } catch {
    entries = []
  }
  const markerTops = new Set<string>()
  for (const e of entries) {
    if (!e.endsWith('.fanout-repo')) continue
    const top = topOf(join(wtDir, e.slice(0, -'.fanout-repo'.length)))
    if (top !== undefined) markerTops.add(top)
  }
  const touchedRoots = new Map<string, string | undefined>()
  const ends = jobEnds()
  let stripped = 0
  for (const e of entries) {
    if (e.endsWith('.fanout-repo')) continue
    const path = join(wtDir, e)
    const dash0 = e.lastIndexOf('-a')
    const job0 = dash0 >= 0 ? e.slice(0, dash0) : e
    const root0 = ends.roots.get(job0) ?? job0
    // A running chain's worktree is never touched.
    if (existsSync(leasePath(root0))) continue
    // Last activity: the job's end, or a later change to the folder itself.
    const ended = ends.at.get(job0)
    const last = Math.max(ended ?? 0, mtimeOf(path) ?? 0)
    if (last === 0) continue
    if (now - last <= REMOVE_AFTER_MS) {
      // Git-ignored files (node_modules, build output, caches) are never part
      // of the saved patch, so a finished worktree sheds them after 2 hours.
      if (ended !== undefined && now - ended > STRIP_AFTER_MS && stripIgnored(path)) stripped += 1
      continue
    }
    const top = topOf(path)
    if (removeWorktree(path, top)) worktrees += 1
    try {
      unlinkSync(`${path}.fanout-repo`)
    } catch {
      // the marker may never have existed
    }
    const dash = e.lastIndexOf('-a')
    const job = dash >= 0 ? e.slice(0, dash) : e
    const root = jobRoot(job)
    if (root !== undefined && !touchedRoots.has(root)) touchedRoots.set(root, top)
  }
  const remaining = new Set<string>()
  try {
    for (const e of readdirSync(wtDir)) {
      if (e.endsWith('.fanout-repo')) continue
      const dash = e.lastIndexOf('-a')
      const job = dash >= 0 ? e.slice(0, dash) : e
      // the job itself too: its ledger lines may be lost or older than the window
      remaining.add(job)
      const root = jobRoot(job)
      if (root !== undefined) remaining.add(root)
    }
  } catch {
    // without a listing every touched root is treated as fully removed
  }
  for (const [root, top] of touchedRoots) {
    if (remaining.has(root) || top === undefined) continue
    deleteRef(top, root)
  }

  // Markers name the repos of older versions that kept no registry: read them before they go.
  const gitDirs = new Set(knownRepos())
  for (const top of markerTops) {
    const g = gitCommonDir(top)
    if (g !== undefined) gitDirs.add(g)
  }
  const refs = sweepRefs([...gitDirs], remaining, now)
  const markers = sweepMarkers(wtDir)

  const trimmed = trimLogs(now)
  const logs = cleanDir(join(dataDir(), 'logs'), 14 * DAY_MS, now, false)
  const patches = cleanDir(join(dataDir(), 'patches'), 30 * DAY_MS, now, false)
  const smoke = cleanDir(join(dataDir(), 'smoke'), 1 * DAY_MS, now, true)
  const repaired = repairLedger(now)
  return `reaped ${leases} leases, stripped ${stripped} worktrees, removed ${worktrees} worktrees, deleted ${logs} logs, ${patches} patches, ${smoke} smoke dirs, repaired ${repaired} ledger lines, swept ${refs} refs and ${markers} markers, trimmed ${trimmed} logs`
}

export function registerHousekeepingStep(): void {
  registerStep('housekeeping', async (ctx) => {
    const summary = await runHousekeeping()
    ctx.updateStatus({ last_housekeeping: nowIso() })
    return summary
  })
}
