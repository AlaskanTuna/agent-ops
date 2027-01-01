import { AccountError, agentOf, loadAccounts } from './accounts'
import type { BuiltCommand } from './adapters/types'
import { SkipCandidate } from './adapters/types'
import { createHash } from 'node:crypto'
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { adapterFor } from './adapters/index'
import { detectCaller } from './caller'
import { kindInfo, type CatalogRow, loadCatalog } from './catalog'
import { chunkClass } from './dataclass'
import { defaultScope } from './classify'
import { billableCost, billableCostAsync, estimate, estimateLine, type Estimate } from './cost'
import { appendEvent, readEvents } from './events'
import { killGroup, readStartTicks, runProcess, workerEnv } from './exec'
import { acquireLease, leasePath } from './lease'
import { reapStaleLeases } from './reaper'
import { dataDir } from './paths'
import { selfArgv } from './self'
import {
  applyEffort,
  candidates,
  nextCandidate,
  noCandidates,
  namedRefusal,
  nextRung,
  refusalReason,
  resolveModel,
  type PickInput
} from './pick'
import { formatLocalHM, noChangeDetail, noChangeNote, renderBlock, type PreFallback, type RenderExtra } from './result'
import {
  appendLearned,
  backoffUntil,
  coolingOf,
  halfOpenTrialKey,
  readLearned,
  readState,
  releaseTrial,
  takeTrial,
  trialStanding,
  waitTarget
} from './state'
import { scrubTail } from './scrub'
import { newId } from './ulid'
import { LEDGER_WINDOW_MS, nowIso, nowMs, sleepClock } from './clock'
import { writeDurable } from './durable'
import { NoSafeCopy, openWorkspace, type Workspace } from './workspace'
import { type Attachment, INPUTS_DIR, attachedLine, resolveAttachments, unattachedPaths } from './attach'

export interface RunOptions {
  brief: string
  dir: string
  kind: string
  dataClass?: 'public' | 'private'
  timeoutS?: number
  startTier?: number
  root?: string
  maxAttempts?: number
  model?: string
  harness?: string
  pin?: boolean
  expect?: string
  escalateFrom?: string
  startEffort?: string
  effort?: string
  noPaid?: boolean
  maxTurns?: number
  allow?: string[]
  attach?: string[]
  bypass?: boolean
  /** --in-place: edit a Git folder directly when no safe copy of it can be made. */
  inPlace?: boolean
  dryRun?: boolean
  /** --no-nudge: a writing job that changed no file is not retried once with a nudge. */
  noNudge?: boolean
}

/** Prefix for the one retry after a writing job changed no file. */
export const NUDGE_TEXT =
  'A previous attempt at this task ended without changing any file. Do not only plan or summarise: make the file edits the task asks for now. If the task truly needs no change, create no files and end with the single line NO_CHANGE_NEEDED: <reason>.\n\n'

/** The reason a worker gave after NO_CHANGE_NEEDED:, from the last such line in its output. */
export function noChangeReason(text: string): string | undefined {
  let found: string | undefined
  for (const m of text.matchAll(/NO_CHANGE_NEEDED:[ \t]*([^\n\\"]*)/g)) {
    const reason = m[1].trim()
    // The nudge itself spells the placeholder; an echo of it is not an answer.
    if (reason === '' || reason.startsWith('<reason>')) continue
    found = reason.slice(0, 300)
  }
  return found
}

function sleepMs(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms))
}

export function findChain(job: string): { root: string; state: 'running' | 'finished' } | undefined {
  if (existsSync(leasePath(job))) return { root: job, state: 'running' }
  const events = readEvents(nowMs() - LEDGER_WINDOW_MS)
  let root: string | undefined
  for (const e of events) {
    if (e.event === 'job_start' && e.job === job) root = String(e.root ?? e.job)
    else if (e.root === job) root = job
  }
  if (!root) return undefined
  return existsSync(leasePath(root)) ? { root, state: 'running' } : { root, state: 'finished' }
}

export function chainExitCode(root: string): number {
  const events = readEvents(nowMs() - LEDGER_WINDOW_MS)
  let last: (typeof events)[number] | undefined
  for (const e of events) {
    if (e.root === root && e.event === 'job_end') last = e
  }
  return last?.outcome === 'ok' || noChangeDetail(last) !== undefined ? 0 : 1
}

function writeBlock(root: string, block: string): void {
  try {
    mkdirSync(join(dataDir(), 'logs'), { recursive: true, mode: 0o700 })
    writeFileSync(join(dataDir(), 'logs', `${root}.block`), block, { mode: 0o600 })
  } catch {
    // block persistence never breaks a run
  }
}

/**
 * A chain that ends before any job_start (a busy trial slot, a pinned model
 * that cannot run) still leaves one ledger event, so `wait`, `ack` and
 * `incident add --job` find it instead of reporting an unknown job.
 */
function recordNoAttempt(root: string, dir: string, detail: string): void {
  const { caller, session, terminal } = detectCaller()
  appendEvent({
    v: 1,
    ts: nowIso(),
    event: 'chain_end',
    id: newId(),
    job: root,
    root,
    outcome: 'no_attempt',
    detail,
    caller,
    ...(session !== undefined ? { session } : {}),
    ...(terminal !== undefined ? { terminal } : {}),
    repo: repoName(dir)
  })
}

/** Render the live block through the same ledger path a later `wait` would use. */
function liveBlock(
  root: string,
  extra: Omit<RenderExtra, 'live'> | undefined,
  live: NonNullable<RenderExtra['live']>
): string {
  const block = renderBlock(root, { ...extra, live })
  if (block === undefined) throw new Error(`fanout: no ledger events for chain ${root}`)
  return block
}

function chainLogTail(path: string): string {
  try {
    return readFileSync(path, 'utf8').trim().split('\n').slice(-3).join(' ')
  } catch {
    return ''
  }
}

/** A pinned active model on cooldown ends with a failure block that `wait` can find, not a refusal. */
function waitablePin(row: CatalogRow, reason: string, pin?: boolean): boolean {
  return pin === true && row.status === 'active' && reason.startsWith('is cooling down')
}

export async function runDetached(o: RunOptions, passthrough: string[]): Promise<{ code: number; block: string }> {
  const briefText = readFileSync(o.brief, 'utf8')
  const briefBytes = Buffer.byteLength(briefText, 'utf8')
  const { rows, warnings, fatal } = loadCatalog()
  if (fatal) {
    console.log(fatal)
    return { code: 3, block: fatal }
  }
  await reapStaleLeases()
  for (const w of warnings) console.error(w)
  const actualClass = o.dataClass ?? chunkClass(o.dir)
  const named = o.model ? resolveModel(rows, o.model, o.harness) : undefined
  const input: PickInput = {
    kind: o.kind,
    startTier: o.startTier ?? named?.tier,
    briefBytes,
    dataClass: actualClass,
    noPaid: o.noPaid,
    named
  }
  const reason = named && namedRefusal(named, input, o.pin)
  if (named && reason && !waitablePin(named, reason, o.pin)) {
    const block = `REFUSED ${named.harness}/${named.model} ${reason}`
    console.log(block)
    return { code: 3, block }
  }
  const list = candidates(rows, input)
  if (list.length === 0 && !reason) {
    const block = noCandidates(rows)
    console.log(block)
    return { code: 3, block }
  }
  const root = newId()
  mkdirSync(join(dataDir(), 'logs'), { recursive: true, mode: 0o700 })
  const chainLog = join(dataDir(), 'logs', `${root}.chain`)
  let fd = -1
  try {
    fd = openSync(chainLog, 'a', 0o600)
  } catch {
    // log failures never break a run
  }
  const [exe, ...args] = selfArgv(['run', ...passthrough, '--root', root])
  const child = spawn(exe, args, {
    cwd: process.cwd(),
    env: { ...process.env },
    detached: true,
    stdio: ['ignore', fd >= 0 ? fd : 'ignore', fd >= 0 ? fd : 'ignore']
  })
  let exited: number | undefined
  child.on('exit', (code, signal) => {
    exited = code ?? (signal ? 1 : 0)
  })
  child.unref()
  const start = Date.now()
  let seen = false
  // A cold start (catalog load, data-class lookup) can take well over 5 s
  // before the chain writes its lease, so wait up to 60 s. A chain that dies
  // before it writes the lease (a refused effort, say) is reported at once.
  while (Date.now() - start < 60000) {
    // A chain that refused or failed before it took a lease leaves its block.
    if (existsSync(leasePath(root)) || existsSync(join(dataDir(), 'logs', `${root}.block`))) {
      seen = true
      break
    }
    if (exited !== undefined) {
      // The chain may have finished between two polls; its block file says so.
      seen = existsSync(leasePath(root)) || existsSync(join(dataDir(), 'logs', `${root}.block`))
      break
    }
    await sleepMs(50)
  }
  if (!seen) {
    const reason = chainLogTail(chainLog)
    const block =
      exited !== undefined
        ? `FAILED detach: the chain exited ${exited} before it started${reason ? `: ${reason}` : ''} (see logs/${root}.chain)`
        : `FAILED detach: the chain did not start (see logs/${root}.chain)`
    console.log(block)
    return { code: exited ? exited : 1, block }
  }
  console.log(`JOB ${root}`)
  console.log(`WAIT run: fanout wait ${root}`)
  return { code: 0, block: `JOB ${root}` }
}

/**
 * Promotion on first use: a trial paid row's first real job proves it. An
 * `ok` job promotes the row; `no_effect` or `worker_error` hides it for 7
 * days. Other outcomes leave the row alone for a later attempt.
 */
function recordFirstUse(
  row: CatalogRow,
  outcome: string,
  caller: string,
  session: string | undefined,
  repo: string
): void {
  if (row.status !== 'trial' || (row.billing !== 'paid' && row.billing !== 'per_call')) return
  const key = `${row.harness}/${row.model}`
  if (readLearned().firstUse.has(key)) return
  if (outcome !== 'ok' && outcome !== 'no_effect' && outcome !== 'worker_error') return
  appendLearned('state.jsonl', {
    ts: nowIso(),
    kind: 'first_use',
    key,
    result: outcome === 'ok' ? 'pass' : 'fail',
    caller,
    ...(session !== undefined ? { session } : {}),
    repo
  })
}

export async function runChain(o: RunOptions): Promise<{ code: number; block: string; root: string }> {
  const depthRaw = Number.parseInt(process.env.FANOUT_DEPTH ?? '0', 10)
  const depth = Number.isFinite(depthRaw) ? depthRaw : 0
  if (depth >= 1) {
    const block = `REFUSED nested fanout (FANOUT_DEPTH=${process.env.FANOUT_DEPTH})`
    console.log(block)
    return { code: 3, block, root: o.root ?? '' }
  }
  const briefText = readFileSync(o.brief, 'utf8')
  const briefBytes = Buffer.byteLength(briefText, 'utf8')
  const briefSha = createHash('sha256').update(briefText, 'utf8').digest('hex')
  const resolvedAttach = resolveAttachments(o.attach ?? [])
  if ('error' in resolvedAttach) {
    console.error(resolvedAttach.error)
    return { code: 2, block: '', root: o.root ?? '' }
  }
  const attachments: Attachment[] = resolvedAttach.attachments
  for (const p of unattachedPaths(briefText, o.dir, attachments).slice(0, 5)) {
    console.error(`NOTE brief mentions ${p} outside the worktree; workers may not be able to read it — pass --attach`)
  }
  const { rows, warnings, fatal } = loadCatalog()
  if (fatal) {
    console.log(fatal)
    return { code: 3, block: fatal, root: o.root ?? '' }
  }
  await reapStaleLeases()
  for (const w of warnings) console.error(w)
  const dir = o.dir
  const actualClass = o.dataClass ?? chunkClass(dir)
  if (o.escalateFrom) {
    const prior = readEvents(nowMs() - 30 * 24 * 3600 * 1000).find(
      (e) => e.event === 'job_start' && e.job === o.escalateFrom
    )
    if (!prior) {
      console.error(`unknown job ${o.escalateFrom}`)
      return { code: 2, block: '', root: o.root ?? '' }
    }
    const rung = nextRung(
      {
        harness: String(prior.harness),
        model: String(prior.model),
        effort: typeof prior.effort === 'string' ? prior.effort : '',
        tier: typeof prior.tier === 'number' ? prior.tier : 1
      },
      rows,
      { kind: o.kind, briefBytes, dataClass: actualClass, noPaid: o.noPaid }
    )
    if (rung === 'top') {
      console.log('REFUSED already at the top tier')
      return { code: 3, block: 'REFUSED already at the top tier', root: o.root ?? '' }
    }
    if (!rung) {
      console.log('REFUSED no eligible candidate')
      return { code: 3, block: 'REFUSED no eligible candidate', root: o.root ?? '' }
    }
    o.model = `${rung.row.harness}/${rung.row.model}`
    o.startEffort = rung.effort
  }
  let startRow: CatalogRow | undefined = o.model ? resolveModel(rows, o.model, o.harness) : undefined
  if (o.model && !startRow) {
    console.error(`unknown model ${o.model}`)
    return { code: 2, block: '', root: o.root ?? '' }
  }
  // --pin never uses another model: remember the row it names.
  const pinnedRow: CatalogRow | undefined = o.pin ? startRow : undefined
  const pickInput = (): PickInput => ({
    kind: o.kind,
    startTier: o.startTier ?? startRow?.tier,
    harness: o.harness,
    briefBytes,
    dataClass: actualClass,
    noPaid: o.noPaid,
    named: startRow
  })
  const reason = startRow && namedRefusal(startRow, pickInput(), o.pin)
  if (startRow && reason && !waitablePin(startRow, reason, o.pin)) {
    const block = `REFUSED ${startRow.harness}/${startRow.model} ${reason}`
    console.log(block)
    return { code: 3, block, root: o.root ?? '' }
  }
  let list = candidates(rows, pickInput())
  let expectedKey = o.expect
  if (o.model && startRow && !o.expect) expectedKey = `${startRow.harness}/${startRow.model}`
  const expectedRow = expectedKey ? resolveModel(rows, expectedKey) : undefined
  if (expectedKey && expectedRow) expectedKey = `${expectedRow.harness}/${expectedRow.model}`
  const inList = (row: CatalogRow): boolean =>
    list.some((c) => c.row.harness === row.harness && c.row.model === row.model)
  let preFallback: PreFallback | undefined
  const pendingSkips: { from: string; reason: string }[] = []
  if (expectedKey) {
    let reason: string | undefined
    if (!expectedRow) reason = 'not in the catalog'
    else if (!inList(expectedRow))
      reason = refusalReason(expectedRow, pickInput())?.replace(/^is /, '') ?? 'not routable'
    const startKey = startRow ? `${startRow.harness}/${startRow.model}` : undefined
    if (reason && startKey === expectedKey) startRow = undefined
    if (reason && startKey !== expectedKey) {
      const start = startRow && inList(startRow) ? startRow : list[0]?.row
      if (start) {
        preFallback = {
          expected: expectedKey,
          reason,
          toHarness: start.harness,
          toModel: start.model
        }
      }
    } else if (!reason && expectedRow && startRow && startKey !== expectedKey) {
      if (inList(startRow)) {
        preFallback = {
          expected: expectedKey,
          reason: 'overridden by --model',
          toHarness: startRow.harness,
          toModel: startRow.model
        }
      } else {
        startRow = undefined
      }
    } else if (reason && !startRow) {
      const start = list[0]?.row
      if (start) {
        preFallback = {
          expected: expectedKey,
          reason,
          toHarness: start.harness,
          toModel: start.model
        }
      }
    }
  }
  const positioned = startRow
  if (positioned) {
    const idx = list.findIndex((c) => c.row.harness === positioned.harness && c.row.model === positioned.model)
    if (idx >= 0) {
      list = list.slice(idx)
    } else {
      startRow = undefined
    }
  }
  if (o.startEffort !== undefined && startRow) {
    const i = list.findIndex((c) => c.row.harness === startRow.harness && c.row.model === startRow.model)
    if (i >= 0) list[i] = { ...list[i], effort: o.startEffort }
  }
  if (pinnedRow && !(list[0]?.row.harness === pinnedRow.harness && list[0]?.row.model === pinnedRow.model)) {
    // The pinned row dropped out of the list (cooling, not routable for this
    // chunk). The list now holds other models: use none of them.
    const key = `${pinnedRow.harness}/${pinnedRow.model}`
    const pinRoot = o.root ?? newId()
    const cooling = coolingOf(readState(nowMs()), pinnedRow)
    const failedText = cooling
      ? `FAILED ${cooling.outcome}: ${key} is cooling down until ${formatLocalHM(cooling.until)}; --pin allows no other model`
      : `REFUSED ${key} is not eligible for this chunk (status, tier, brief size, data class or --no-paid); --pin allows no other model`
    recordNoAttempt(pinRoot, dir, failedText)
    const block = liveBlock(
      pinRoot,
      { notes: [], failedText },
      {
        job: pinRoot,
        harness: pinnedRow.harness,
        model: pinnedRow.model,
        outcome: cooling?.outcome ?? 'refused',
        attempt: 0
      }
    )
    console.log(block)
    writeBlock(pinRoot, block)
    return { code: cooling ? 1 : 3, block, root: pinRoot }
  }
  if (o.pin && list.length > 1) list = list.slice(0, 1)
  if (list.length === 0) {
    const block = noCandidates(rows)
    console.log(block)
    return { code: 3, block, root: o.root ?? '' }
  }
  if (o.bypass && !inGit(dir)) {
    console.error('--bypass needs a git repository')
    return { code: 2, block: '', root: o.root ?? '' }
  }
  if (o.effort !== undefined) {
    const applied = applyEffort(list, o.effort)
    if ('refuse' in applied) {
      console.error(applied.refuse)
      return { code: 2, block: '', root: o.root ?? '' }
    }
    if (applied.note) console.error(applied.note)
  }
  const timeoutS = o.timeoutS ?? 1500
  const maxAttempts = o.maxAttempts ?? 8
  const adapterDefaults = adapterFor(list[0].row.harness).defaults
  const maxTurns = o.maxTurns ?? adapterDefaults?.maxTurns ?? 8
  // A default turn cap that a job runs into is raised once, to 3x (at most 500),
  // for the same model. An explicit --max-turns and per-call rows are never raised.
  let turnsNow = maxTurns
  let turnRetried = false
  // A writing job that exits 0 and changes no file gets one retry on the same
  // model with a nudge in front of the brief (a fresh attempt, a fresh workspace).
  let nudgeRetried = false
  let briefFile = o.brief
  let nudgeBriefPath: string | undefined
  if (o.dryRun) {
    process.env.FANOUT_DRYRUN = '1'
    const first = list[0]
    const built = adapterFor(first.row.harness).build({
      model: first.row.model,
      effort: first.effort,
      cwd: dir,
      briefPath: o.brief,
      job: newId(),
      outDir: join(dataDir(), 'logs'),
      timeoutS,
      maxTurns,
      bypass: o.bypass ?? false,
      allow: o.allow ?? []
    })
    const redacted = built.argv.map((a) => (built.secrets.includes(a) ? '[secret]' : a))
    const line = `DRYRUN ${first.row.harness}/${first.row.model} effort=${first.effort} cwd=${built.cwd} argv=${JSON.stringify(redacted)}`
    console.log(line)
    for (const a of attachments) console.log(`ATTACH .fanout/inputs/${a.name} <- ${a.src}`)
    return { code: 0, block: line, root: o.root ?? '' }
  }
  const job = o.root ?? newId()
  const root = o.root ?? job
  const lease = acquireLease(root)
  let workerPgid = 0
  let signal: 'SIGTERM' | 'SIGINT' | undefined
  const killWorker = () => {
    if (workerPgid) {
      killGroup(workerPgid, 'SIGTERM')
      const t = setTimeout(() => killGroup(workerPgid, 'SIGKILL'), 2000)
      if (t.unref) t.unref()
    }
  }
  const onTerm = () => {
    signal = 'SIGTERM'
    killWorker()
  }
  const onInt = () => {
    signal = 'SIGINT'
    killWorker()
  }
  process.once('SIGTERM', onTerm)
  process.once('SIGINT', onInt)
  try {
    // Every attempt reads this copy: the caller may reuse or delete its own file. It also names the attached inputs.
    const workerBrief = join(dataDir(), 'logs', `${root}.brief`)
    mkdirSync(join(dataDir(), 'logs'), { recursive: true, mode: 0o700 })
    writeDurable(
      workerBrief,
      attachments.length > 0 ? `${briefText.replace(/\s+$/, '')}\n\n${attachedLine(attachments)}\n` : briefText
    )
    briefFile = workerBrief
    const { caller, session, terminal } = detectCaller()
    const repo = repoName(dir)
    const tried = new Set<string>()
    const deferred = new Set<string>()
    const skippedHarness = new Set<string>()
    const notes: string[] = []
    const attempts: { harness: string; model: string; outcome: string; resetsHHMM?: string }[] = []
    const unknownCounts = new Map<string, number>()
    let pendingReason: string | undefined = o.escalateFrom ? 'escalate' : undefined
    let attempt = 0
    let waited = false
    let prevJob = ''
    let activeTrial: string | undefined
    let trialNoted = false
    let finalJob = root
    let finalHarness = ''
    let finalModel = ''
    let finalOutcome = 'unknown'
    let finalWorktree: string | undefined
    let finalPatch: string | undefined
    const liveValues = (): NonNullable<RenderExtra['live']> => ({
      job: finalJob,
      harness: finalHarness,
      model: finalModel,
      outcome: finalOutcome,
      attempt,
      ...(finalWorktree ? { worktree: finalWorktree } : {}),
      ...(finalPatch ? { patch: finalPatch } : {})
    })
    let stopNote: string | undefined
    const writeNudgeBrief = (): boolean => {
      try {
        const path = join(dataDir(), 'logs', `${root}.nudge-brief`)
        mkdirSync(join(dataDir(), 'logs'), { recursive: true, mode: 0o700 })
        writeFileSync(path, NUDGE_TEXT + readFileSync(workerBrief, 'utf8'), { mode: 0o600 })
        nudgeBriefPath = path
        briefFile = path
        return true
      } catch {
        return false
      }
    }
    /** End the chain between attempts, preserving the cost of completed work. */
    const interrupted = (error?: AccountError): { code: number; block: string; root: string } => {
      if (activeTrial) {
        releaseTrial(activeTrial)
        activeTrial = undefined
      }
      const failedText = error ? `FAILED ${error.message}` : `FAILED interrupted by ${signal} before the next attempt`
      if (attempts.length === 0) recordNoAttempt(root, dir, failedText)
      const block = liveBlock(root, { ...(preFallback ? { preFallback } : {}), notes, failedText }, liveValues())
      console.log(block)
      writeBlock(root, block)
      return { code: error ? 1 : signal === 'SIGTERM' ? 143 : 130, block, root }
    }
    for (;;) {
      if (signal) return interrupted()
      const next = nextCandidate(list, tried, skippedHarness, deferred)
      if (!next) {
        // A trial row that was busy before may be free now. Ask again before giving up.
        if (deferred.size > 0 && nextCandidate(list, tried, skippedHarness, new Set())) {
          deferred.clear()
          continue
        }
        const now = nowMs()
        const full = candidates(rows, { ...pickInput(), includeCooling: true }).filter(
          (c) => !skippedHarness.has(c.row.harness)
        )
        const target = waitTarget(
          readState(now),
          full.map((c) => c.row)
        )
        if (target && !waited && !o.pin && target.until - now < 30 * 60 * 1000) {
          const waitS = Math.max(1, Math.ceil((target.until - now) / 1000))
          console.error(`WAIT ${waitS}s until ${formatLocalHM(target.until)}`)
          await sleepClock(waitS * 1000, () => signal !== undefined)
          if (signal) continue
          waited = true
          notes.push(
            `NOTE waited ${waitS}s for ${target.harness}/${target.model} to reset (${formatLocalHM(target.until)})`
          )
          const fresh = readState(nowMs())
          for (const key of [...tried]) {
            const slash = key.indexOf('/')
            if (!coolingOf(fresh, { harness: key.slice(0, slash), model: key.slice(slash + 1) })) tried.delete(key)
          }
          deferred.clear()
          list = candidates(rows, pickInput())
          continue
        }
        for (const sk of pendingSkips) notes.push(`NOTE ${sk.from} not started (${sk.reason})`)
        const triedText = attempts.map((a) => `${a.harness}/${a.model} (${a.outcome})`).join(', ')
        const failedText = `FAILED all candidates exhausted. Tried: ${triedText}`
        if (attempt === 0) recordNoAttempt(root, dir, failedText)
        const block = liveBlock(
          root,
          {
            ...(preFallback ? { preFallback } : {}),
            notes,
            failedText
          },
          liveValues()
        )
        console.log(block)
        writeBlock(root, block)
        return { code: 1, block, root }
      }
      const adapter = adapterFor(next.row.harness)
      const preflight = await adapter.preflight({ quick: true })
      if (!preflight.ok) {
        skippedHarness.add(next.row.harness)
        notes.push(`NOTE ${next.row.harness}: ${preflight.detail}`)
        appendEvent({
          v: 1,
          ts: nowIso(),
          event: 'limit_hit',
          id: newId(),
          job: root,
          root,
          harness: next.row.harness,
          model: '*',
          scope: 'account',
          outcome: 'worker_error',
          source: 'backoff',
          until: new Date(nowMs() + 15 * 60 * 1000).toISOString(),
          caller,
          ...(session !== undefined ? { session } : {}),
          ...(terminal !== undefined ? { terminal } : {}),
          repo
        })
        continue
      }
      const gateRowKey = `${next.row.harness}/${next.row.model}`
      const trialKey = halfOpenTrialKey(readState(nowMs()), next.row)
      // An unproven trial row takes at most one concurrent job: claim it
      // atomically, and route elsewhere while another chain holds it.
      const gated = next.row.status === 'trial' && trialStanding(next.row, readLearned(), nowMs()) !== 'promoted'
      const heldKey = trialKey ?? (gated ? gateRowKey : undefined)
      if (activeTrial && activeTrial !== heldKey) {
        releaseTrial(activeTrial)
        activeTrial = undefined
      }
      if (heldKey && !takeTrial(heldKey)) {
        const another = nextCandidate(list, tried, skippedHarness, new Set([...deferred, gateRowKey]))
        if (another) {
          deferred.add(gateRowKey)
          continue
        }
        // Nothing else can run (always so with --pin): wait for the slot, for
        // at most the job's timeout, rather than end with nothing tried.
        const slotNote = `NOTE waiting for trial slot on ${gateRowKey} (one job at a time until proven)`
        if (!notes.includes(slotNote)) {
          notes.push(slotNote)
          console.error(slotNote)
        }
        const waitStart = Date.now()
        let got = false
        while (!signal && Date.now() - waitStart < timeoutS * 1000) {
          await sleepMs(500)
          if (takeTrial(heldKey)) {
            got = true
            break
          }
        }
        if (!got) {
          const waitedS = Math.round((Date.now() - waitStart) / 1000)
          const failedText = signal
            ? `FAILED interrupted by ${signal} while waiting for the trial slot on ${gateRowKey}`
            : `FAILED ${gateRowKey} is busy: another job held its trial slot for ${waitedS}s (one job at a time until proven). Retry later.`
          if (attempt === 0) recordNoAttempt(root, dir, failedText)
          const block = liveBlock(
            root,
            { ...(preFallback ? { preFallback } : {}), notes, failedText },
            { ...liveValues(), harness: next.row.harness, model: next.row.model }
          )
          console.log(block)
          writeBlock(root, block)
          return { code: signal === 'SIGTERM' ? 143 : signal === 'SIGINT' ? 130 : 1, block, root }
        }
      }
      // The previous attempt or a concurrent chain may have cooled the whole account.
      activeTrial = heldKey
      try {
        loadAccounts()
      } catch (err) {
        if (err instanceof AccountError) return interrupted(err)
        throw err
      }
      const fresh = loadCatalog().rows.find((r) => r.harness === next.row.harness && r.model === next.row.model)
      const input = pickInput()
      // A planned retry can continue its own first use even after a no-effect verdict.
      if (pendingReason === 'retry') input.named = next.row
      const denied = fresh && refusalReason(fresh, input)
      if (!fresh || denied) {
        if (heldKey) releaseTrial(heldKey)
        activeTrial = undefined
        tried.add(gateRowKey)
        pendingSkips.push({ from: gateRowKey, reason: denied?.replace(/^is /, '') ?? 'not in the catalog' })
        pendingReason = 'fallback'
        briefFile = workerBrief
        turnsNow = maxTurns
        continue
      }
      next.row =
        fresh.status === 'trial' && trialStanding(fresh, readLearned(), nowMs()) === 'promoted'
          ? { ...fresh, status: 'active' }
          : fresh
      attempt += 1
      const job = attempt === 1 ? root : newId()
      finalJob = job
      finalHarness = next.row.harness
      finalModel = next.row.model
      if (next.row.status === 'trial' && !trialNoted) {
        trialNoted = true
        notes.push(`NOTE model ${next.row.harness}/${next.row.model} has no proof of compatibility yet`)
      }
      if (trialKey) {
        appendEvent({
          v: 1,
          ts: nowIso(),
          event: 'trial',
          id: newId(),
          job,
          root,
          harness: next.row.harness,
          model: next.row.model,
          caller,
          ...(session !== undefined ? { session } : {}),
          ...(terminal !== undefined ? { terminal } : {}),
          repo
        })
      }
      const startTs = nowMs()
      const startMono = performance.now()
      let ws: Workspace
      try {
        ws = openWorkspace(dir, root, job, attempt, attachments, o.inPlace === true)
      } catch (err) {
        if (!(err instanceof NoSafeCopy)) throw err
        if (activeTrial) {
          releaseTrial(activeTrial)
          activeTrial = undefined
        }
        const failedText = `FAILED no safe copy: ${err.message}. ${attempts.length === 0 ? 'Nothing was run' : 'The chain stopped'}. Fix the repository, or pass --in-place to let the worker edit ${dir} directly.`
        if (attempts.length === 0) recordNoAttempt(root, dir, failedText)
        const block = liveBlock(root, { ...(preFallback ? { preFallback } : {}), notes, failedText }, liveValues())
        console.log(block)
        writeBlock(root, block)
        return { code: 1, block, root }
      }
      if (ws.inPlace !== undefined) {
        const note = `NOTE no safe copy (${ws.inPlace}); --in-place let the worker edit ${dir} directly`
        if (!notes.includes(note)) notes.push(note)
      }
      // Outside a worktree the inputs sit in the job's own folder, so the brief must name that one.
      let attemptBrief = briefFile
      if (attachments.length > 0 && ws.inputsDir !== INPUTS_DIR) {
        attemptBrief = join(dataDir(), 'logs', `${job}.inputs-brief`)
        const text = readFileSync(briefFile, 'utf8').replaceAll(`${INPUTS_DIR}/`, `${ws.inputsDir}/`)
        writeDurable(attemptBrief, text)
      }
      // An adapter can refuse a candidate before anything starts (brief too large for argv, missing key):
      // note it and move on without a job_start, so nothing is spent and nothing is reported as run.
      let built: BuiltCommand
      try {
        built = adapter.build({
          model: next.row.model,
          effort: next.effort,
          cwd: ws.cwd,
          briefPath: attemptBrief,
          job,
          outDir: join(dataDir(), 'logs'),
          timeoutS,
          maxTurns: turnsNow,
          bypass: o.bypass ?? false,
          allow: o.allow ?? []
        })
      } catch (err) {
        if (!(err instanceof SkipCandidate)) throw err
        const prefix = `${next.row.harness}: `
        const why = err.reason.startsWith(prefix) ? err.reason.slice(prefix.length) : err.reason
        notes.push(`NOTE ${prefix}${why}`)
        tried.add(`${next.row.harness}/${next.row.model}`)
        pendingSkips.push({ from: `${next.row.harness}/${next.row.model}`, reason: why })
        pendingReason = 'fallback'
        ws.discard()
        attempt -= 1
        if (activeTrial) {
          releaseTrial(activeTrial)
          activeTrial = undefined
        }
        continue
      }
      if (signal) {
        ws.discard()
        return interrupted()
      }
      if (ws.submodules) {
        const note = 'NOTE this repository has submodules; the worker cannot see or change the files inside them'
        if (!notes.includes(note)) notes.push(note)
      }
      for (const sk of pendingSkips.splice(0)) {
        notes.push(
          `FALLBACK ${sk.from} not started (${sk.reason}) -> ${next.row.harness}/${next.row.model}. Tell the user, then run: fanout ack ${root}`
        )
      }
      let est: Estimate | undefined
      const billable = next.row.billing === 'paid' || next.row.billing === 'per_call'
      if (billable) {
        try {
          const e = estimate(next.row, o.kind, { maxTurns, effort: next.effort })
          if (e && (e.usd !== undefined || e.mc !== undefined)) {
            est = e
            console.error(estimateLine(next.row, e))
          }
        } catch {
          console.error('NOTE cost estimate failed')
        }
      }
      appendEvent({
        v: 1,
        ts: nowIso(),
        event: 'job_start',
        id: newId(),
        job,
        root,
        harness: next.row.harness,
        model: next.row.model,
        effort: next.effort,
        tier: next.row.tier,
        kind: o.kind,
        max_turns: turnsNow,
        data_class: actualClass,
        workspace: ws.mode === 'git' ? ws.worktree : dir,
        ...(ws.baseSha ? { base_sha: ws.baseSha } : {}),
        attempt,
        reason: pendingReason ?? (attempt === 1 ? (o.escalateFrom ? 'escalate' : 'initial') : 'fallback'),
        ...(attempt === 1 ? (o.escalateFrom ? { from_job: o.escalateFrom } : {}) : { from_job: prevJob }),
        ...(expectedKey ? { expected: expectedKey } : {}),
        billing: next.row.billing,
        ...(est?.usd !== undefined ? { cost_est_usd: est.usd } : {}),
        ...(est?.mc !== undefined ? { cost_est_mc: est.mc, calls_est: est.calls } : {}),
        brief_sha: briefSha,
        caller,
        ...(session !== undefined ? { session } : {}),
        ...(terminal !== undefined ? { terminal } : {}),
        repo
      })
      pendingReason = undefined
      lease.update({ job, agent: agentOf(next.row.harness), harness: next.row.harness, model: next.row.model })
      const env = workerEnv(adapter, built)
      const logOut = join(dataDir(), 'logs', `${job}.log`)
      const logErr = join(dataDir(), 'logs', `${job}.err`)
      const out = await runProcess(built.argv, {
        cwd: built.cwd,
        env,
        timeoutS,
        logOut,
        logErr,
        secrets: built.secrets,
        ...(built.stdinPath !== undefined ? { stdinPath: built.stdinPath } : {}),
        ...(built.stdinText !== undefined ? { stdinText: built.stdinText } : {}),
        onSpawn: (info) => {
          workerPgid = info.pgid
          lease.update({ pgid: info.pgid, workerTicks: readStartTicks(info.pid) })
        }
      })
      const finishAttempt = (o?: { tried?: boolean; release?: boolean }): void => {
        prevJob = job
        if (o?.tried !== false) tried.add(`${next.row.harness}/${next.row.model}`)
        if (o?.release !== false && activeTrial) {
          releaseTrial(activeTrial)
          activeTrial = undefined
        }
        if (ws.mode === 'git') {
          finalWorktree = ws.worktree
          const fin = ws.finish(job)
          if (fin.patch) finalPatch = fin.patch
        } else {
          ws.finish(job)
        }
      }
      const endTs = nowMs()
      const virtual = process.env.FANOUT_NOW
      const durationS = Math.round(virtual ? endTs - startTs : performance.now() - startMono) / 1000
      if (signal) {
        const detail = `interrupted by ${signal}`
        finalOutcome = 'worker_error'
        attempts.push({ harness: next.row.harness, model: next.row.model, outcome: 'worker_error' })
        let logUsage
        try {
          logUsage = adapter.usage(readFileSync(logOut, 'utf8'))
        } catch {
          logUsage = undefined
        }
        const interruptCost = billable
          ? billableCost(next.row, est, logUsage, 'computed from the worker log')
          : undefined
        appendEvent({
          v: 1,
          ts: nowIso(),
          event: 'job_end',
          id: newId(),
          job,
          root,
          harness: next.row.harness,
          model: next.row.model,
          outcome: 'worker_error',
          detail,
          exit: out.exit,
          duration_s: durationS,
          ...interruptCost?.fields,
          caller,
          ...(session !== undefined ? { session } : {}),
          ...(terminal !== undefined ? { terminal } : {}),
          repo
        })
        finishAttempt()
        const block = liveBlock(root, { ...(preFallback ? { preFallback } : {}), notes }, liveValues())
        console.log(block)
        writeBlock(root, block)
        return { code: signal === 'SIGTERM' ? 143 : 130, block, root }
      }
      // Read usage from the full worker log: out.stdout keeps only the last
      // 256 KB, and a long run's final event can fill all of it.
      let usageText = out.stdout
      try {
        usageText = readFileSync(logOut, 'utf8')
      } catch {
        // fall back to the captured tail
      }
      const usage = adapter.usage(usageText)
      const classified = adapter.classify(out, endTs)
      let outcome = classified.outcome
      if (outcome === 'ok' && kindInfo(o.kind).writes) {
        const changed = ws.changedFiles()
        if (Array.isArray(changed) && changed.length === 0) outcome = 'no_effect'
        const ignored = outcome === 'no_effect' ? ws.ignoredFiles() : []
        if (ignored.length > 0) {
          notes.push(
            `NOTE the repository ignores what the worker wrote, so no patch has it: ${ignored.slice(0, 3).join(', ')}`
          )
        }
      }
      // Only the nudged retry was told it may answer NO_CHANGE_NEEDED.
      const noChange =
        outcome === 'no_effect' && nudgeRetried
          ? noChangeReason(scrubTail(usageText, built.secrets, briefText))
          : undefined
      finalOutcome = outcome
      const normalCost = billable
        ? await billableCostAsync(
            next.row,
            est,
            usage,
            startTs,
            endTs,
            root,
            adapter,
            (h, agent) => adapterFor(h, agent).proxyBacked === true
          )
        : { fields: { cost_source: usage ? 'computed' : 'unknown' } as Record<string, unknown>, line: undefined }
      const endEvent: Record<string, unknown> = {
        v: 1,
        ts: nowIso(),
        event: 'job_end',
        id: newId(),
        job,
        root,
        harness: next.row.harness,
        model: next.row.model,
        outcome,
        ...(noChange !== undefined ? { detail: `no_change_needed: ${noChange}` } : {}),
        exit: out.exit,
        duration_s: durationS,
        ...normalCost.fields,
        caller,
        ...(session !== undefined ? { session } : {}),
        ...(terminal !== undefined ? { terminal } : {}),
        repo
      }
      if (classified.pattern) endEvent.pattern = classified.pattern
      if (usage) {
        endEvent.tokens_in = usage.tokensIn
        endEvent.tokens_out = usage.tokensOut
        endEvent.tokens_cached = usage.tokensCached
      }
      if (outcome !== 'ok') {
        endEvent.stderr_tail = scrubTail(out.stderr + '\n' + out.stdout.slice(-2048), built.secrets, briefText)
      }
      appendEvent(endEvent)
      const rowKey = `${next.row.harness}/${next.row.model}`
      recordFirstUse(next.row, outcome, caller, session, repo)
      // Outside a worktree the edits are in the user's own files, so another attempt would run on top of them.
      const dirtyStop = (): string | undefined => {
        if (ws.mode !== 'plain') return undefined
        const changed = ws.changedFiles()
        if (changed !== 'unknown' && changed.length === 0) return undefined
        if (changed === 'unknown' && !kindInfo(o.kind).writes) return undefined
        const may = changed === 'unknown' ? 'may have changed' : 'changed'
        stopNote = `NOTE attempt ${attempt} ${may} files outside git; not retrying`
        attempts.push({ harness: next.row.harness, model: next.row.model, outcome })
        finishAttempt()
        const block = liveBlock(
          root,
          { ...(preFallback ? { preFallback } : {}), notes: [...notes, stopNote], failedText: '' },
          liveValues()
        )
        console.log(block)
        writeBlock(root, block)
        return block
      }
      const hitTurnCap =
        outcome === 'job_error' &&
        (/max.?turns/i.test(classified.pattern ?? '') || /error_max_turns/.test(out.stdout.slice(-4096)))
      if (
        hitTurnCap &&
        o.maxTurns === undefined &&
        !turnRetried &&
        next.row.billing !== 'per_call' &&
        turnsNow < 500 &&
        attempt < maxAttempts
      ) {
        const stopBlock = dirtyStop()
        if (stopBlock !== undefined) return { code: 1, block: stopBlock, root }
        const raised = Math.min(500, turnsNow * 3)
        notes.push(
          `NOTE ${next.row.harness}/${next.row.model} hit its ${turnsNow}-turn limit; retrying once with ${raised} turns`
        )
        turnRetried = true
        turnsNow = raised
        attempts.push({ harness: next.row.harness, model: next.row.model, outcome })
        pendingReason = 'retry'
        finishAttempt({ tried: false, release: false })
        continue
      }
      if (
        outcome === 'no_effect' &&
        noChange === undefined &&
        !o.noNudge &&
        !nudgeRetried &&
        next.row.billing !== 'per_call' &&
        attempt < maxAttempts &&
        writeNudgeBrief()
      ) {
        notes.push(`NOTE ${rowKey} changed no file; retrying once with a nudge`)
        nudgeRetried = true
        attempts.push({ harness: next.row.harness, model: next.row.model, outcome })
        pendingReason = 'retry'
        finishAttempt({ tried: false, release: false })
        continue
      }
      if (noChange !== undefined) {
        finishAttempt()
        notes.push(noChangeNote(noChange))
        const block = liveBlock(root, { ...(preFallback ? { preFallback } : {}), notes }, liveValues())
        console.log(block)
        writeBlock(root, block)
        return { code: 0, block, root }
      }
      if (outcome === 'job_error' || outcome === 'no_effect') {
        finishAttempt()
        const failed =
          outcome === 'job_error'
            ? `FAILED job_error: ${classified.match ?? 'job_error'}. The chunk is too large or malformed for this model; split it, or run: fanout run --escalate-from ${finalJob}${o.noPaid ? ' --no-paid' : ''}`
            : `FAILED no_effect: the worker exited 0 but changed no file. Read LOG=${logOut}, then re-brief, or run: fanout run --escalate-from ${finalJob}${o.noPaid ? ' --no-paid' : ''}`
        const block = liveBlock(
          root,
          {
            ...(preFallback ? { preFallback } : {}),
            notes,
            failedText: failed
          },
          liveValues()
        )
        console.log(block)
        writeBlock(root, block)
        return { code: 1, block, root }
      }
      const capStop = (outcome: string): string | undefined => {
        if (!o.pin && attempt < maxAttempts) return undefined
        attempts.push({ harness: next.row.harness, model: next.row.model, outcome })
        finishAttempt()
        const triedText = attempts.map((a) => `${a.harness}/${a.model} (${a.outcome})`).join(', ')
        const block = liveBlock(
          root,
          {
            ...(preFallback ? { preFallback } : {}),
            notes,
            failedText: o.pin
              ? `FAILED all candidates exhausted. Tried: ${triedText}`
              : `FAILED stopped after ${maxAttempts} attempts. Tried: ${triedText}`
          },
          liveValues()
        )
        console.log(block)
        writeBlock(root, block)
        return block
      }
      if (outcome === 'unknown') {
        const seen = (unknownCounts.get(rowKey) ?? 0) + 1
        unknownCounts.set(rowKey, seen)
        if (seen === 1 && attempt < maxAttempts) {
          const stopBlock = dirtyStop()
          if (stopBlock !== undefined) return { code: 1, block: stopBlock, root }
          attempts.push({ harness: next.row.harness, model: next.row.model, outcome })
          pendingReason = 'retry'
          finishAttempt({ tried: false, release: false })
          continue
        }
      }
      if (outcome === 'timeout') {
        const dirty = dirtyStop()
        if (dirty !== undefined) return { code: 1, block: dirty, root }
        const prior = attempts.filter((a) => a.outcome === 'timeout').length
        attempts.push({ harness: next.row.harness, model: next.row.model, outcome })
        finishAttempt()
        if (prior >= 1) {
          const triedText = attempts.map((a) => `${a.harness}/${a.model} (${a.outcome})`).join(', ')
          const note = 'NOTE timed out twice; split the chunk or raise --timeout'
          const block = liveBlock(
            root,
            {
              ...(preFallback ? { preFallback } : {}),
              notes: [...notes, note],
              failedText: `FAILED timed out twice. Tried: ${triedText}`
            },
            liveValues()
          )
          console.log(block)
          writeBlock(root, block)
          return { code: 1, block, root }
        }
        const stopBlock = capStop(outcome)
        if (stopBlock !== undefined) return { code: 1, block: stopBlock, root }
        continue
      }
      let resetMs: number | undefined
      let resetSource: string | undefined
      if (
        outcome === 'rate_limited' ||
        outcome === 'quota_exhausted' ||
        outcome === 'credits_exhausted' ||
        outcome === 'auth_error' ||
        outcome === 'model_unavailable' ||
        outcome === 'worker_error' ||
        // One unexplained failure is no proof that the model is unavailable.
        (outcome === 'unknown' && (unknownCounts.get(rowKey) ?? 0) > 1)
      ) {
        const scope = classified.scope ?? defaultScope(outcome)
        const at =
          classified.until ??
          (classified.cooldownS !== undefined
            ? startTs + classified.cooldownS * 1000
            : backoffUntil(next.row.harness, next.row.model, scope, startTs))
        resetSource = classified.until !== undefined ? 'stated' : 'backoff'
        if (resetSource === 'stated') resetMs = at
        appendEvent({
          v: 1,
          ts: nowIso(),
          event: 'limit_hit',
          id: newId(),
          job,
          root,
          harness: next.row.harness,
          model: next.row.model,
          scope,
          outcome,
          source: resetSource,
          until: new Date(at).toISOString(),
          caller,
          ...(session !== undefined ? { session } : {}),
          ...(terminal !== undefined ? { terminal } : {}),
          repo
        })
      }
      if (outcome !== 'ok') {
        const stopBlock = dirtyStop()
        if (stopBlock !== undefined) return { code: 1, block: stopBlock, root }
      }
      if (
        outcome === 'rate_limited' ||
        outcome === 'quota_exhausted' ||
        outcome === 'credits_exhausted' ||
        outcome === 'auth_error' ||
        outcome === 'model_unavailable' ||
        outcome === 'worker_error' ||
        outcome === 'unknown'
      ) {
        attempts.push({
          harness: next.row.harness,
          model: next.row.model,
          outcome,
          ...(resetMs !== undefined ? { resetsHHMM: formatLocalHM(resetMs) } : {})
        })
        finishAttempt()
        void stopNote
        const stopBlock = capStop(outcome)
        if (stopBlock !== undefined) return { code: 1, block: stopBlock, root }
        continue
      }
      attempts.push({ harness: next.row.harness, model: next.row.model, outcome })
      finishAttempt()
      const block = liveBlock(root, { ...(preFallback ? { preFallback } : {}), notes }, liveValues())
      console.log(block)
      writeBlock(root, block)
      return { code: outcome === 'ok' ? 0 : 1, block, root }
    }
  } finally {
    if (nudgeBriefPath) rmSync(nudgeBriefPath, { force: true })
    process.removeListener('SIGTERM', onTerm)
    process.removeListener('SIGINT', onInt)
    lease.release()
  }
}

function inGit(dir: string): boolean {
  try {
    const p = Bun.spawnSync(['git', '-C', dir, 'rev-parse', '--show-toplevel'], {
      stdout: 'ignore',
      stderr: 'ignore'
    })
    return p.exitCode === 0
  } catch {
    return false
  }
}

function repoName(dir: string): string {
  try {
    const p = Bun.spawnSync(['git', '-C', dir, 'rev-parse', '--show-toplevel'], {
      stdout: 'pipe',
      stderr: 'ignore'
    })
    if (p.exitCode === 0) {
      const top = p.stdout.toString().trim()
      const base = top.split('/').pop() ?? dir
      if (base) return base
    }
  } catch {
    // fall through
  }
  if (existsSync(dir)) return dir.split('/').filter(Boolean).pop() ?? dir
  return dir
}
