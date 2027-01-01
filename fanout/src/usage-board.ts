import { headroom, type Account, type Meter } from './usage'
import { resetTime } from './usage-forecast'

// The text of `fanout usage` (also `quota`): one row per account, the one to use first on top.

const NAMES: Record<string, string> = {
  claude: 'Claude',
  claude2: 'Claude 2',
  codex: 'Codex',
  codex2: 'Codex 2',
  agy: 'AGY',
  openrouter: 'OpenRouter',
  agentrun: 'AgentRun',
  meta: 'Meta',
  river: 'River',
  'anthropic-api': 'Anthropic API',
  'openai-api': 'OpenAI API'
}
const NAME_W = 15
const COL_W = 23 // one window: bar 10, percent 5, gap 2, reset 6
function span(ms: number): string {
  const mins = Math.max(0, Math.round(ms / 60000))
  if (mins < 60) return `${mins}m`
  if (mins < 48 * 60) return `${Math.round(mins / 60)}h`
  return `${Math.round(mins / 1440)}d`
}

/** Time to a reset as `30m`, `5h` or `4d`; the provider's own words when they are not a date. */
export function resetIn(resets: string | undefined, now: number): string {
  const t = resetTime(resets, now)
  return Number.isFinite(t) ? span(t - now) : (resets ?? '')
}

/** The window that runs out first: `5h in ~40m`, `Lasts`, or `–` when nothing can be said. */
export function outlook(meters: Meter[], now: number): { text: string; ms: number } {
  const ends = meters
    .filter((m) => typeof m.emptyAt === 'string')
    .map((m) => ({ name: m.label.startsWith('week') ? 'Week' : '5h', ms: Date.parse(m.emptyAt as string) - now }))
    .sort((x, y) => x.ms - y.ms)
  if (ends.length > 0) {
    const { name, ms } = ends[0]
    return { text: ms < 60000 ? `${name} Empty` : `${name} in ~${span(ms)}`, ms }
  }
  return { text: meters.some((m) => m.emptyAt === null) ? 'Lasts' : '–', ms: Infinity }
}

const PINK = '38;2;255;111;145'
const TEAL = '38;2;95;227;218'
const YELLOW = '38;2;255;215;135'
const RED = '1;38;2;255;95;95'

export function renderBoard(accounts: Account[], now: number, colour = false): string {
  const paint = (code: string, s: string): string => (colour && s.trim() !== '' ? `\x1b[${code}m${s}\x1b[0m` : s)
  const dim = (s: string): string => paint('2', s)
  const bold = (s: string): string => paint('1', s)
  const name = (a: Account): string => NAMES[a.id] ?? a.id
  const out: string[] = ['']
  const push = (...cells: string[]): void => {
    out.push(`  ${cells.join('')}`.trimEnd())
  }

  /** `last` cells are not padded, so a line never ends in spaces. */
  const meter = (m: Meter | undefined, tone: string, last = true): string => {
    if (m === undefined) return last ? '' : ''.padEnd(COL_W)
    const left = Math.max(0, Math.min(100, m.leftPct))
    // Something left never looks empty, and something used never looks full.
    const full = left === 0 ? 0 : left === 100 ? 10 : Math.max(1, Math.min(9, Math.round(left / 10)))
    const pct = `${Math.round(left)}%`.padStart(5)
    const level = left < 10 ? paint(RED, pct) : left < 30 ? paint(YELLOW, pct) : bold(pct)
    const reset = resetIn(m.resets, now)
    return `${paint(tone, '━'.repeat(full))}${dim('─'.repeat(10 - full))}${level}  ${dim(last ? reset : reset.padEnd(COL_W - 17))}`
  }

  // Red when less than 3 hours are left, yellow when it ends before the reset, quiet when it lasts.
  const runsOut = (meters: (Meter | undefined)[]): string => {
    const o = outlook(
      meters.filter((m) => m !== undefined),
      now
    )
    return o.ms === Infinity ? dim(o.text) : paint(o.ms < 3 * 3600000 ? RED : YELLOW, o.text)
  }

  const subs = accounts.filter((a) => a.kind === 'subscription')
  const rank = (a: Account): number => (a.problem ? -1 : (headroom(a) ?? -1))
  if (subs.length > 0) {
    push(
      bold('Subscriptions'.padEnd(NAME_W)),
      paint(PINK, '5h Left'.padEnd(COL_W)),
      paint(TEAL, 'Week Left'.padEnd(COL_W)),
      bold('Runs Out')
    )
    for (const a of [...subs].sort((x, y) => rank(y) - rank(x))) {
      if (a.problem) {
        push(dim(name(a).padEnd(NAME_W)), paint(YELLOW, a.problem))
        continue
      }
      const h5 = a.meters.find((m) => m.label === '5h')
      const week = a.meters.find((m) => m.label === 'week')
      push(
        name(a).padEnd(NAME_W),
        h5 ? meter(h5, PINK, false) : dim('No Limit'.padEnd(COL_W)),
        meter(week, TEAL, false),
        runsOut([h5, week])
      )
      // A Claude model's own window (Fable) is always shown; another group (AGY's Claude/GPT) only when it runs out first.
      for (const m of a.meters) {
        const part = /^(week|5h) (.+)$/.exec(m.label)
        if (!part && m !== h5 && m !== week) push(dim(`  ${m.label}`.padEnd(NAME_W)), meter(m, TEAL))
        const plan = part?.[1] === '5h' ? h5 : week
        if (!part || (!a.id.startsWith('claude') && m.leftPct >= (plan?.leftPct ?? 101))) continue
        const cells =
          part[1] === '5h' ? [meter(m, PINK, false), ''.padEnd(COL_W)] : [''.padEnd(COL_W), meter(m, TEAL, false)]
        push(dim(`  ${part[2]}`.padEnd(NAME_W)), ...cells, runsOut([m]))
      }
      if (a.note) push(''.padEnd(NAME_W), paint(YELLOW, a.note))
    }
  }

  if (subs.some((a) => a.meters.some((m) => m.emptyAt !== undefined)))
    out.push('', `  ${dim('Runs Out is an estimate from your recent use. The newest days count most.')}`)

  const apis = accounts.filter((a) => a.kind === 'api')
  const noBalance: Account[] = []
  if (apis.length > 0) {
    if (subs.length > 0) out.push('')
    push(bold('Pay As You Go'.padEnd(NAME_W)), dim('This Month'.padStart(10)), dim('Left'.padStart(12)))
    for (const a of [...apis].sort((x, y) => Number(Boolean(x.problem)) - Number(Boolean(y.problem)))) {
      if (a.problem) {
        push(dim(name(a).padEnd(NAME_W)), paint(YELLOW, a.problem))
        continue
      }
      const usd = (n: number | undefined): string => (n === undefined ? '–' : `$${n.toFixed(2)}`)
      const left = `${a.source === 'ledger+credit' && a.leftUsd !== undefined ? '~' : ''}${usd(a.leftUsd)}`.padStart(12)
      const expires = /^credit expires (.+)$/.exec(a.note ?? '')?.[1]
      const missing = a.leftUsd === undefined && a.source === 'ledger'
      if (missing) noBalance.push(a)
      const note = expires ? `Expires ${expires}` : missing ? '' : (a.note ?? '')
      const low = a.leftUsd !== undefined && a.leftUsd < 5
      const shown = a.leftUsd === undefined ? dim(left) : low ? paint(YELLOW, left) : bold(left)
      push(name(a).padEnd(NAME_W), usd(a.spentUsd).padStart(10), shown, note ? dim(`   ${note}`) : '')
    }
  }
  if (noBalance.length > 0) {
    out.push('')
    push(dim(`– Balance unknown. Set it once: quota --credit ${noBalance[0].id}=<usd>`))
  }
  if (subs.length + apis.length === 0) push('No Accounts Found')
  out.push('')
  return out.join('\n')
}
