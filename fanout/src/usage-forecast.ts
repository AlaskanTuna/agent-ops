import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { dataDir } from './paths'
import type { Account, Meter } from './usage'

// When does a quota run out? Time left = % left / average % used per hour.
//
// Weekly windows: the average covers the last 7 days. What was used since the window opened is known exactly
// (100 - left); the days before that come from the saved snapshots. 5h windows: only the pace since it opened,
// because an average over nights and breaks says nothing about the next hour.

const HOUR = 3600000
const WEEK = 7 * 24 * HOUR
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

/** Percent used between the first and last reading. A rise is a reset: what is missing from 100 was used after it. */
function usedBetween(readings: Reading[]): number {
  let used = 0
  for (let i = 1; i < readings.length; i++) {
    const drop = readings[i - 1].leftPct - readings[i].leftPct
    used += drop >= 0 ? drop : 100 - readings[i].leftPct
  }
  return used
}

/** Time until the quota is empty in ms (Infinity when nothing is being used), or undefined without enough evidence. */
export function timeToEmpty(m: Meter, readings: Reading[], now: number): number | undefined {
  if (m.leftPct <= 0) return 0
  const reset = resetTime(m.resets, now)
  const weekly = m.label.startsWith('week')
  if (!Number.isFinite(reset) || (!weekly && !m.label.startsWith('5h'))) return undefined
  const opened = reset - (weekly ? WEEK : 5 * HOUR)
  let span = Math.max(0, now - opened)
  let used = 100 - m.leftPct
  if (weekly) {
    const before = readings.filter((r) => r.at >= now - WEEK && r.at < opened)
    if (before.length > 1) {
      span += before[before.length - 1].at - before[0].at
      used += usedBetween(before)
    }
  }
  if (span < (weekly ? MIN_WEEK : MIN_5H)) return undefined
  return used <= 0 ? Infinity : (m.leftPct / used) * span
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
