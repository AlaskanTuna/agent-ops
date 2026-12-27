import { registerCommand } from '../cli'
import { nowMs } from '../clock'
import { readAccounts, recordUsage, setCredit } from '../usage'
import { renderBoard } from '../usage-board'
import { addForecasts, readHistory } from '../usage-forecast'

const CREDIT_IDS = ['meta', 'river', 'anthropic-api', 'openai-api', 'agentrun']

function usage(): string {
  return `usage: fanout usage [--json] [--watch [minutes]] [--credit <${CREDIT_IDS.join('|')}>=<usd>]`
}

export async function runUsage(rawArgs: string[]): Promise<number> {
  const args = [...rawArgs]
  let json = false
  let watchMin: number | undefined
  while (args.length > 0) {
    const a = args.shift()
    if (a === '--json') json = true
    else if (a === '--watch') {
      watchMin = 10
      if (args.length > 0 && !args[0].startsWith('--')) watchMin = Number(args.shift())
      if (!Number.isFinite(watchMin) || watchMin < 1) {
        console.error(usage())
        return 2
      }
    } else if (a === '--credit') {
      const m = /^([a-z-]+)=(\d+(?:\.\d+)?)$/.exec(args.shift() ?? '')
      if (!m || !CREDIT_IDS.includes(m[1])) {
        console.error(usage())
        return 2
      }
      setCredit(m[1], Number(m[2]))
      console.log(`CREDIT ${m[1]} $${m[2]} from now; later spend is subtracted from it`)
      return 0
    } else {
      console.error(usage())
      return 2
    }
  }
  for (;;) {
    const accounts = await readAccounts()
    recordUsage(accounts)
    addForecasts(accounts, readHistory(nowMs()), nowMs())
    if (json) console.log(JSON.stringify(accounts, null, 2))
    else {
      const board = renderBoard(accounts, nowMs(), process.stdout.isTTY === true && !process.env.NO_COLOR)
      if (watchMin === undefined) console.log(board)
      else {
        const at = new Date().toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })
        console.log(`\x1b[2J\x1b[H${board}\n  Updated ${at}, every ${watchMin} min (ctrl+c stops)`)
      }
    }
    if (watchMin === undefined) return 0
    await Bun.sleep(watchMin * 60 * 1000)
  }
}

registerCommand('usage', runUsage)
