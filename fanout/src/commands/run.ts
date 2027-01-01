import { commandName } from '../self'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { runChain, runDetached } from '../run'
import { briefProblem } from '../brief'
import { resolveAttachments } from '../attach'
import { unknownKindMessage } from '../catalog'
import { notifyOnce } from '../notify'
import { findChainRoot } from './ack'
import { fullHarness, fullModelSpec } from '../harness-alias'
import { registerCommand } from '../cli'

function usage(): string {
  return `usage: ${commandName} run --brief <file> --dir <dir> --kind <kind> [options]`
}

export async function runRun(rawArgs: string[]): Promise<number> {
  let brief = ''
  let dir = ''
  let kind = ''
  let dataClass: 'public' | 'private' | undefined
  let timeoutS: number | undefined
  let startTier: number | undefined
  let detach = false
  let root: string | undefined
  let maxAttempts: number | undefined
  let model: string | undefined
  let harness: string | undefined
  let pin = false
  let expect: string | undefined
  let escalateFrom: string | undefined
  let effort: string | undefined
  let noPaid = false
  let noNudge = false
  let maxTurns: number | undefined
  let bypass = false
  let inPlace = false
  let dryRun = false
  const allow: string[] = []
  const attach: string[] = []
  const args = [...rawArgs]
  while (args.length > 0) {
    const a = args.shift()
    if (a === '--brief') brief = args.shift() ?? ''
    else if (a === '--dir') dir = args.shift() ?? ''
    else if (a === '--kind') kind = args.shift() ?? ''
    else if (a === '--model') model = fullModelSpec(args.shift() ?? '')
    else if (a === '--harness') harness = fullHarness(args.shift() ?? '')
    else if (a === '--pin') pin = true
    else if (a === '--expect') expect = fullModelSpec(args.shift() ?? '')
    else if (a === '--escalate-from') escalateFrom = args.shift() ?? ''
    else if (a === '--effort') effort = args.shift() ?? ''
    else if (a === '--no-paid') noPaid = true
    else if (a === '--no-nudge') noNudge = true
    else if (a === '--max-turns') {
      const n = Number(args.shift() ?? '')
      if (!Number.isFinite(n) || n <= 0) {
        console.error(usage())
        return 2
      }
      maxTurns = Math.floor(n)
    } else if (a === '--allow') allow.push(args.shift() ?? '')
    else if (a === '--attach') attach.push(args.shift() ?? '')
    else if (a === '--bypass') bypass = true
    else if (a === '--in-place') inPlace = true
    else if (a === '--dry-run') dryRun = true
    else if (a === '--tier') {
      const t = Number(args.shift() ?? '')
      if (t !== 1 && t !== 2 && t !== 3) {
        console.error(usage())
        return 2
      }
      startTier = t
    } else if (a === '--timeout') {
      const t = Number(args.shift() ?? '')
      if (!Number.isFinite(t) || t <= 0) {
        console.error(usage())
        return 2
      }
      timeoutS = t
    } else if (a === '--detach') detach = true
    else if (a === '--root') root = args.shift() ?? ''
    else if (a === '--max-attempts') {
      const n = Number(args.shift() ?? '')
      if (!Number.isFinite(n) || n < 1) {
        console.error('--max-attempts must be 1 or more')
        return 2
      }
      maxAttempts = Math.floor(n)
    } else if (a === '--public' || a === '--private') {
      if (dataClass) {
        console.error('--public and --private conflict')
        return 2
      }
      dataClass = a === '--public' ? 'public' : 'private'
    } else {
      console.error(usage())
      return 2
    }
  }
  if (!brief || !dir || !kind) {
    console.error(usage())
    return 2
  }
  if (escalateFrom && (model || pin)) {
    console.error('--escalate-from cannot be combined with --model or --pin')
    return 2
  }
  // Refuse before anything detaches or any model is called.
  const badKind = unknownKindMessage(kind)
  if (badKind) {
    console.error(badKind)
    return 2
  }
  if (!existsSync(brief)) {
    console.error(`cannot read brief ${brief}`)
    return 2
  }
  const badBrief = briefProblem(brief)
  if (badBrief) {
    console.error(badBrief)
    return 2
  }
  const badAttach = resolveAttachments(attach)
  if ('error' in badAttach) {
    console.error(badAttach.error)
    return 2
  }
  if (detach) {
    const passthrough = rawArgs.filter((a) => a !== '--detach')
    const { code } = await runDetached(
      { brief, dir, kind, dataClass, timeoutS, startTier, model, harness, noPaid, pin },
      passthrough
    )
    return code
  }
  const { code, block } = await runChain({
    brief,
    dir,
    kind,
    dataClass,
    timeoutS,
    startTier,
    root,
    maxAttempts,
    model,
    harness,
    pin,
    expect,
    escalateFrom,
    effort,
    noPaid,
    noNudge,
    maxTurns,
    allow,
    attach,
    bypass,
    inPlace,
    dryRun
  })
  const fanoutLine = /^FANOUT job=([0-9A-HJKMNP-TV-Z]{26}) /m.exec(block)
  if (fanoutLine) {
    await notifyOnce(findChainRoot(fanoutLine[1]) ?? fanoutLine[1], block)
  }
  return code
}

registerCommand('run', runRun)
