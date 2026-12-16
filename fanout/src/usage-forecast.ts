import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { dataDir } from './paths'
import type { Account, Meter } from './usage'

// When does a quota run out? Time left = % left / % used per hour.
//
// Weekly windows: the pace is an average over up to 7 days in which each day counts half as much as the day after it,
// so a busy or a quiet spell shows within a day without one odd day deciding everything. The saved snapshots say when
// the use happened; what was used since the window opened is known even without them (100 - left).
// 5h windows: only the pace since it opened, because other days say nothing about the next hour.

const HOUR = 3600000
const WEEK = 7 * 24 * HOUR
const HALF_LIFE = 24 * HOUR
const RESET_RISE = 5 // a smaller rise is the provider's rounding
const MIN_WEEK = 12 * HOUR // less evidence than this gives no forecast
const MIN_5H = HOUR / 3
const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec']

export interface Reading {
  at: number
  leftPct: number
}
/** `<account>/<meter label>` to its readings, oldest first. */
export type History = Map<string, Reading[]>

/** An ISO time, `5am`, or `Dec 22, 2pm` (local; a day or year that is not given is the next such one). NaN when none. */
export function resetTime(text: string | undefined, now: number): number {
  if (text === undefined) return NaN
  if (/^\d{4}-\d{2}-\d{2}T/.test(text)) return Date.parse(text)
  const m = /^(?:([A-Z][a-z]{2}) (\d{1,2}), )?(\d{1,2})(?::(\d{2}))? ?([ap])m$/i.exec(text.trim())
  if (!m) return NaN
  const t = new Date(now)
  t.setHours((Number(m[3]) % 12) + (m[5].toLowerCase() === 'p' ? 12 : 0), Number(m[4] ?? 0), 0, 0)
  if (m[1] === undefined) {
    if (t.getTime() < now - 60000) t.setDate(t.getDate() + 1)
    return t.getTime()
  }
  const month = MONTHS.indexOf(m[1].toLowerCase())
  if (month < 0) return NaN
  t.setMonth(month, Number(m[2]))
  if (t.getTime() < now - 24 * HOUR) t.setFullYear(t.getFullYear() + 1)
  return t.getTime()
}

/** The weight of the time between two moments: 1 per ms now, half of that a day ago. */
function weight(from: number, to: number, now: number): number {
  const at = (t: number): number => 2 ** ((t - now) / HALF_LIFE)
  return (HALF_LIFE / Math.LN2) * (at(to) - at(from))
}

/** Weighted % used per ms over runs of readings, and the time they cover. Nothing is known about the time between runs. */
function pace(runs: Reading[][], now: number): { perMs: number; span: number } {
  let span = 0
  let total = 0
  let sum = 0
  for (const run of runs) {
    let prev = run[0]
    for (const r of run.slice(1)) {
      const ms = r.at - prev.at
      if (ms < 60000 && r !== run[run.length - 1]) continue // too close together to tell a pace
      if (ms <= 0) continue
      const drop = prev.leftPct - r.leftPct
      // A rise is a reset: what is missing from 100 was used after it.
      const used = drop >= 0 ? drop : drop > -RESET_RISE ? 0 : 100 - r.leftPct
      const w = weight(prev.at, r.at, now)
      span += ms
      total += w
      sum += (used / ms) * w
      prev = r
    }
  }
  return { perMs: total > 0 ? sum / total : 0, span }
}

/** Time until the quota is empty in ms (Infinity when nothing is being used), or undefined without enough evidence. */
export function timeToEmpty(m: Meter, readings: Reading[], now: number): number | undefined {
  if (m.leftPct <= 0) return 0
  const reset = resetTime(m.resets, now)
  const weekly = m.label.startsWith('week')
  if (!Number.isFinite(reset) || (!weekly && !m.label.startsWith('5h'))) return undefined
  const opened = reset - (weekly ? WEEK : 5 * HOUR)
  const last = { at: now, leftPct: m.leftPct }
  const open = { at: opened, leftPct: 100 }
  if (!weekly) {
    const { perMs, span } = pace([[open, last]], now)
    return span < MIN_5H ? undefined : perMs > 0 ? m.leftPct / perMs : Infinity
  }
  const recent = readings.filter((r) => r.at >= now - WEEK && r.at < now)
  const before = recent.filter((r) => r.at < opened)
  const since = recent.filter((r) => r.at > opened)
  const { perMs, span } = pace(
    [before, [open, ...since, last]].filter((r) => r.length > 1),
    now
  )
  if (span < MIN_WEEK) return undefined
  return perMs > 0 ? m.leftPct / perMs : Infinity
}

/** Sets `emptyAt` on each window that will run out before it resets, or null on one that will last. */
export function addForecasts(accounts: Account[], history: History, now: number): void {
  for (const a of accounts) {
    for (const m of a.meters) {
      const ms = timeToEmpty(m, history.get(`${a.id}/${m.label}`) ?? [], now)
      if (ms === undefined) continue
      m.emptyAt = now + ms < resetTime(m.resets, now) || ms === 0 ? new Date(now + ms).toISOString() : null
    }
  }
}

/** The snapshots of the last 7 days. A missing or damaged file only means a shorter history. */
export function readHistory(now: number): History {
  const out: History = new Map()
  const months = new Set([now - WEEK, now].map((t) => new Date(t).toISOString().slice(0, 7)))
  for (const month of months) {
    let text = ''
    try {
      text = readFileSync(join(dataDir(), 'usage', `${month}.jsonl`), 'utf8')
    } catch {
      continue
    }
    for (const line of text.split('\n')) {
      try {
        const r = JSON.parse(line) as { ts: string; id: string; meters?: Meter[] }
        const at = Date.parse(r.ts)
        if (!(at >= now - WEEK && at <= now)) continue
        for (const m of r.meters ?? []) {
          if (typeof m.leftPct !== 'number') continue
          const key = `${r.id}/${m.label}`
          const list = out.get(key)
          if (list) list.push({ at, leftPct: m.leftPct })
          else out.set(key, [{ at, leftPct: m.leftPct }])
        }
      } catch {
        // a cut-off or damaged line
      }
    }
  }
  for (const list of out.values()) list.sort((x, y) => x.at - y.at)
  return out
}
