import { expect, test } from 'bun:test'
import type { Account } from '../src/usage'
import { renderBoard, resetIn } from '../src/usage-board'

const NOW = Date.parse('2026-12-16T00:00:00Z')
const sub = (id: string, meters: Account['meters'], more: Partial<Account> = {}): Account => ({
  id,
  kind: 'subscription',
  meters,
  ...more
})
const ACCOUNTS: Account[] = [
  sub('claude', [
    { label: 'week', leftPct: 96, resets: 'Dec 22, 2pm' },
    { label: 'week Fable', leftPct: 60, resets: 'Dec 22, 2pm' }
  ]),
  sub('claude2', [], { problem: 'signed out; run: claude2 auth login' }),
  sub('codex', [
    { label: '5h', leftPct: 100, resets: '2026-12-16T05:00:00Z' },
    { label: 'week', leftPct: 26, resets: '2026-12-19T00:00:00Z' }
  ]),
  sub('agy', [
    { label: 'week', leftPct: 100, resets: '2026-12-22T00:00:00Z' },
    { label: '5h', leftPct: 100, resets: '2026-12-16T05:00:00Z' },
    { label: 'week Claude/GPT', leftPct: 100 }
  ]),
  { id: 'openrouter', kind: 'api', meters: [], problem: 'key refused (401); make a new key at openrouter.ai/keys' },
  { id: 'agentrun', kind: 'api', meters: [], spentUsd: 171.01, leftUsd: 328.99, note: 'credit expires 2027-03-03' },
  { id: 'meta', kind: 'api', meters: [], spentUsd: 12.82, source: 'ledger', note: 'no balance API; set it once: x' },
  { id: 'river', kind: 'api', meters: [], spentUsd: 0.98, leftUsd: 9, source: 'ledger+credit' }
]
const strip = (s: string): string => s.replace(/\x1b\[[0-9;]*m/g, '')
const row = (text: string, name: string): string => text.split('\n').find((l) => l.trim().startsWith(name)) ?? ''

test('one row per subscription, the one with most left first, problems last', () => {
  const text = renderBoard(ACCOUNTS, NOW)
  const at = ['AGY', 'Claude ', 'Codex', 'Claude 2'].map((n) => text.indexOf(`  ${n}`))
  expect(at.every((x) => x > 0)).toBe(true)
  expect([...at].sort((a, b) => a - b)).toEqual(at)
  expect(row(text, 'Codex')).toMatch(/100%\s+5h.*26%\s+3d/)
})

test('a plan without a 5h window says so, and a signed out account says what to run', () => {
  const text = renderBoard(ACCOUNTS, NOW)
  expect(row(text, 'Claude ')).toContain('No Limit')
  expect(row(text, 'Claude 2')).toContain('signed out; run: claude2 auth login')
})

test("a Claude model's own window is always listed; AGY's model group only when it is tighter than the plan", () => {
  const text = renderBoard(ACCOUNTS, NOW)
  expect(row(text, 'Fable')).toMatch(/60%/)
  expect(text).not.toContain('Claude/GPT')
  const roomy = renderBoard(
    [
      sub('claude', [
        { label: 'week', leftPct: 75 },
        { label: 'week Fable', leftPct: 100 }
      ])
    ],
    NOW
  )
  expect(row(roomy, 'Fable')).toMatch(/100%/)
})

test('money: spent, left, typed-in credit, expiry, and one hint for all missing balances', () => {
  const text = renderBoard(ACCOUNTS, NOW)
  expect(row(text, 'AgentRun')).toMatch(/\$171\.01\s+\$328\.99\s+Expires 2027-03-03/)
  expect(row(text, 'River')).toContain('~$9.00')
  expect(row(text, 'Meta')).toMatch(/\$12\.82\s+–/)
  expect(row(text, 'OpenRouter')).toContain('key refused (401)')
  expect(text.match(/quota --credit/g)).toHaveLength(1)
  expect(text).toContain('quota --credit meta=<usd>')
})

test('plain text has no escapes; colour changes nothing but colour; lines fit 80 columns', () => {
  const plain = renderBoard(ACCOUNTS, NOW)
  const colour = renderBoard(ACCOUNTS, NOW, true)
  expect(plain).not.toContain('\x1b')
  expect(colour).toContain('\x1b[')
  expect(strip(colour)).toBe(plain)
  for (const line of plain.split('\n')) expect([line, line.length <= 80]).toEqual([line, true])
})

test('runs out: the window that ends first, lasts, or unknown', () => {
  const inH = (h: number): string => new Date(NOW + h * 3600000).toISOString()
  const text = renderBoard(
    [
      sub('codex', [
        { label: '5h', leftPct: 50, emptyAt: inH(2) },
        { label: 'week', leftPct: 26, emptyAt: inH(20) }
      ]),
      sub('codex2', [
        { label: '5h', leftPct: 90, emptyAt: null },
        { label: 'week', leftPct: 72, emptyAt: inH(80) },
        { label: 'week Fable', leftPct: 60, emptyAt: inH(60) }
      ]),
      sub('agy', [{ label: 'week', leftPct: 97, emptyAt: null }]),
      sub('claude', [{ label: 'week', leftPct: 0, emptyAt: inH(0) }]),
      sub('claude2', [{ label: 'week', leftPct: 99 }])
    ],
    NOW
  )
  expect(row(text, 'Codex  ')).toMatch(/5h in ~2h$/)
  expect(row(text, 'Codex 2')).toMatch(/Week in ~3d$/)
  expect(row(text, 'Fable')).toMatch(/Week in ~3d$/)
  expect(row(text, 'AGY')).toMatch(/Lasts$/)
  expect(row(text, 'Claude  ')).toMatch(/Week Empty$/)
  expect(row(text, 'Claude 2')).toMatch(/–$/)
  expect(text).toContain('Runs Out is an estimate')
  for (const line of text.split('\n')) expect(line.length).toBeLessThanOrEqual(84)
})

test('nothing to show is still a board', () => {
  expect(renderBoard([], NOW)).toContain('No Accounts Found')
})

test('reset times are short; a provider date without a year is read as the next one', () => {
  expect(resetIn('2026-12-16T00:30:00Z', NOW)).toBe('30m')
  expect(resetIn('2026-12-16T05:00:00Z', NOW)).toBe('5h')
  expect(resetIn('2026-12-20T00:00:00Z', NOW)).toBe('4d')
  expect(resetIn('Dec 22, 2pm', NOW)).toMatch(/^[67]d$/)
  expect(resetIn('Jan 2, 9:30am', NOW)).toMatch(/^1[78]d$/)
  expect(resetIn('5am', NOW)).toMatch(/^(\d+h|\d+m)$/)
  expect(resetIn('soon', NOW)).toBe('soon')
  expect(resetIn(undefined, NOW)).toBe('')
})
