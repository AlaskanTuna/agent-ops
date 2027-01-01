import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { account, accounts, loadAccounts, needsPaid } from '../accounts'
import { loadCatalog } from '../catalog'
import { nowIso } from '../clock'
import { candidates, refusalReason, type PickInput } from '../pick'
import { selfArgv } from '../self'
import { runDiscover } from '../upkeep/discover'
import { appendLearned } from '../state'

const task = 'Read sample.txt. Summarize it in one sentence in summary.txt. Do not change anything else.'
const label = (id: string) => account(id)?.name ?? id

export async function testJob(progress: (message: string) => void, signal: AbortSignal) {
  loadAccounts()
  const input: PickInput = { kind: 'summarize', briefBytes: Buffer.byteLength(task), dataClass: 'public', noPaid: true }
  // Extra Codex logins inherit only models they actually list.
  let { rows } = loadCatalog()
  const missing = accounts().filter(
    (a) =>
      a.agent === 'codex' && a.id !== 'codex' && !a.paid && !needsPaid(a) && !rows.some((row) => row.harness === a.id)
  )
  if (missing.length) {
    await runDiscover(missing.map((a) => a.id)).catch(() => {})
    rows = loadCatalog().rows
  }
  rows = rows.filter((r) => !account(r.harness)?.paid)
  const ranked = candidates(rows, input).map((c) => c.row)
  const row = ranked[0] ?? rows.find((r) => r.status === 'trial' && !refusalReason(r, { ...input, named: r }))
  if (!row) return { error: 'No free job is available. Run agent-ops setup to add a signed-in subscription account.' }
  const next = ranked.find((r) => r.harness !== row.harness)
  const key = row.harness + '/' + row.model
  signal.throwIfAborted()
  const dir = mkdtempSync(join(tmpdir(), 'fanout-sample-'))
  try {
    const brief = join(dir, 'brief.txt')
    writeFileSync(brief, task)
    writeFileSync(
      join(dir, 'sample.txt'),
      'The library opens at nine. On Fridays it stays open until eight for the reading club.\n'
    )
    progress(label(row.harness) + ' is reading a sample file')
    const start = Date.now()
    const proc = Bun.spawn(
      selfArgv([
        'run',
        '--kind',
        'summarize',
        '--brief',
        brief,
        '--dir',
        dir,
        '--public',
        '--pin',
        '--model',
        key,
        '--no-paid',
        '--max-attempts',
        '1',
        '--no-nudge',
        '--timeout',
        '180'
      ]),
      {
        env: { ...process.env, FANOUT_NO_LAZY: '1' },
        detached: true,
        stdin: 'ignore',
        stdout: 'pipe',
        stderr: 'ignore'
      }
    )
    const stop = () => proc.kill('SIGTERM')
    signal.addEventListener('abort', stop, { once: true })
    const timer = setTimeout(stop, 180000)
    const [code, out] = await Promise.all([proc.exited, new Response(proc.stdout).text()]).finally(() => {
      signal.removeEventListener('abort', stop)
      clearTimeout(timer)
    })
    signal.throwIfAborted()
    const outcome = /^FANOUT .*? outcome=(\w+)/m.exec(out)?.[1]
    if (code !== 0 || outcome !== 'ok') {
      const reason =
        outcome?.replaceAll('_', ' ') ?? (out.includes('REFUSED') ? 'job refused' : 'agent could not start')
      return { error: `${label(row.harness)}: ${reason}. Run agent-ops doctor, then agent-ops setup.` }
    }
    if (row.status === 'trial')
      appendLearned('state.jsonl', {
        ts: nowIso(),
        kind: 'smoke',
        key,
        result: 'pass',
        detail: 'Setup test job succeeded'
      })
    const seconds = Math.max(1, Math.round((Date.now() - start) / 1000))
    return {
      lines: [
        'Ran on   ' + label(row.harness),
        'Took     ' + seconds + (seconds === 1 ? ' second' : ' seconds'),
        'Cost     ' + (row.billing === 'free' ? 'free' : 'included in your plan'),
        'Next up  ' + (next ? label(next.harness) + ', if this one hits its limit' : 'no other account')
      ]
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}
