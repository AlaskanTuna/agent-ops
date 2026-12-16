import { expect, test } from 'bun:test'
import type { Account } from '../src/usage'
import { addForecasts, resetTime, timeToEmpty } from '../src/usage-forecast'

const NOW = Date.parse('2026-12-16T00:00:00Z')
const H = 3600000
const inH = (h: number): string => new Date(NOW + h * H).toISOString()
const at = (hoursAgo: number, leftPct: number) => ({ at: NOW - hoursAgo * H, leftPct })

test('a week window uses its own average since it opened', () => {
  // opened 96 h ago, 80% used: 20% left lasts 24 h
  expect(timeToEmpty({ label: 'week', leftPct: 20, resets: inH(72) }, [], NOW)).toBeCloseTo(24 * H, -2)
})

test('a steady pace gives the same answer however it was recorded', () => {
  // 1% per hour for 72 h, over an older reset 24 h ago
  const readings = [at(72, 50), at(60, 38), at(48, 26), at(24.0001, 2), at(12, 88)]
  const ms = timeToEmpty({ label: 'week', leftPct: 76, resets: inH(144) }, readings, NOW)
  expect((ms as number) / H).toBeCloseTo(76, 0)
})

test('recent days count more: each day half as much as the day after it', () => {
  // opened 48 h ago: 10% on the first day, 30% on the last. Weights 1/4 and 1/2 give 23.3% a day.
  const m = { label: 'week', leftPct: 60, resets: inH(120) }
  expect((timeToEmpty(m, [at(24, 90)], NOW) as number) / H).toBeCloseTo((60 / (70 / 3)) * 24, 0)
  // the same use with the busy day first lasts longer; without readings it is the plain average
  expect((timeToEmpty(m, [at(24, 70)], NOW) as number) / H).toBeCloseTo((60 / (50 / 3)) * 24, 0)
  expect((timeToEmpty(m, [], NOW) as number) / H).toBeCloseTo(72, 0)
})

test('a reading that goes up by a point or two is rounding, not a reset', () => {
  const m = { label: 'week', leftPct: 52, resets: inH(120) }
  expect((timeToEmpty(m, [at(24, 76), at(12, 63), at(11.9, 64)], NOW) as number) / H).toBeCloseTo(52, -1)
})

test('a 5h window uses only its own pace', () => {
  expect(timeToEmpty({ label: '5h', leftPct: 20, resets: inH(1) }, [at(100, 100), at(50, 0)], NOW)).toBeCloseTo(H, -2)
})

test('too little evidence, no reset time or an unknown window gives no forecast; unused lasts', () => {
  expect(timeToEmpty({ label: 'week', leftPct: 90, resets: inH(160) }, [], NOW)).toBeUndefined()
  expect(timeToEmpty({ label: '5h', leftPct: 90, resets: inH(4.9) }, [], NOW)).toBeUndefined()
  expect(timeToEmpty({ label: 'week', leftPct: 90 }, [], NOW)).toBeUndefined()
  expect(timeToEmpty({ label: '24h', leftPct: 90, resets: inH(2) }, [], NOW)).toBeUndefined()
  expect(timeToEmpty({ label: 'week', leftPct: 100, resets: inH(72) }, [], NOW)).toBe(Infinity)
  expect(timeToEmpty({ label: 'week', leftPct: 0 }, [], NOW)).toBe(0)
})

test('accounts: emptyAt is a time before the reset, or null when the quota lasts', () => {
  const a: Account = {
    id: 'codex',
    kind: 'subscription',
    meters: [
      { label: '5h', leftPct: 80, resets: inH(1) },
      { label: 'week', leftPct: 20, resets: inH(72) }
    ]
  }
  addForecasts([a], new Map(), NOW)
  expect(a.meters[0].emptyAt).toBeNull()
  expect(Date.parse(a.meters[1].emptyAt as string)).toBeCloseTo(NOW + 24 * H, -3)
})

test('provider dates: the next such day or year', () => {
  const now = new Date(2026, 11, 30, 12).getTime()
  expect(resetTime('Jan 2, 9:30am', now)).toBe(new Date(2027, 0, 2, 9, 30).getTime())
  expect(resetTime('Dec 31, 12am', now)).toBe(new Date(2026, 11, 31, 0).getTime())
  expect(resetTime('5am', now)).toBe(new Date(2026, 11, 31, 5).getTime())
  expect(resetTime('11pm', now)).toBe(new Date(2026, 11, 30, 23).getTime())
  expect(resetTime('soon', now)).toBeNaN()
})
