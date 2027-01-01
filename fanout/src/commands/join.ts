import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as p from '@clack/prompts'
import { homeDir } from '../paths'
import { writeDurable } from '../durable'
import { configPath } from '../accounts'
import { apply as setupAccounts } from '../setup/apply'
import { detect } from '../setup/detect'
import { plan } from '../setup/plan'
import { choose, firstJob, leaders, show, wrap } from '../setup/screen'
import { receiver, type Choices, type Preview, type Result } from '../sync/apply'
import { decode, type JoinCode } from '../sync/code'
import { fetchSetup } from '../sync/fetch'
import { itemKind } from '../sync/items'
import { access, answer, Cancelled, clean, command, report } from '../sync/screens'
import {
  checkKey,
  checkParent,
  checkRevision,
  ensureDir,
  readState,
  stateDir,
  writeState,
  type Setup
} from '../sync/state'
import { timer } from '../sync/timer'
import { makeKey } from '../sync/trust'
import { SyncError, type Manifest, type ReadFiles } from '../sync/types'

export const folders = () => ({ home: homeDir(), state: stateDir(), config: join(homeDir(), '.config/agent-ops/sync') })
export const current = () => readState('setup')
export const save = (setup: Setup) => writeState('setup', setup)
type Fetched = Awaited<ReturnType<typeof fetchSetup>>

const allowed: Parameters<typeof receiver>[0] = (id, kind) => itemKind(id) === kind || kind === 'link'
const client = receiver(allowed)

function received({ applied, held, waiting, skipped = [] }: Result) {
  const count = applied.length
  const list = held.map(({ id, reason }) => clean(id + ' (' + reason + ')'))
  report({ held: list, problem: undefined, failed: undefined })
  return {
    updated: count,
    held: list,
    kept: waiting.map(clean),
    message:
      `${count} item${count === 1 ? '' : 's'} updated.` +
      (list.length ? ' ' + list.length + ' held: ' + list.join(', ') : '') +
      (waiting.length ? ' ' + waiting.length + ' kept.' : '') +
      (skipped.length ? ' ' + skipped.join('. ') : '')
  }
}

async function apply({ manifest, read, omitted }: Fetched, choices: Choices, run: typeof client.apply) {
  const old = readState('active')?.manifest.items
  const risks: string[] = []
  // A first join already listed every skill.
  for (const [id, item] of old ? Object.entries(manifest.items) : []) {
    if (item.kind !== 'skill') continue
    const prior = old?.[id]
    const before = prior?.kind === 'skill' ? prior.files : {}
    const gains = new Set<string>()
    for (const [name, file] of Object.entries(item.files)) {
      if (!before[name]) {
        if (/(^|\/)hooks?(\/|\.|$)/i.test(name)) gains.add('hook')
        if (/(^|\/)scripts?\/|\.(sh|py|rb|[cm]?js|ts|ps1|bash)$/i.test(name)) gains.add('script')
      }
      if (file.mode === 0o755 && before[name]?.mode !== 0o755) gains.add('execute permission')
      if (name === 'SKILL.md' && file.sha256 !== before[name]?.sha256) {
        const text = (await read(id, [name])).get(name)?.toString() ?? ''
        if (/^\s*hooks?:/im.test(text)) gains.add('hook')
        if (/^\s*(allowed-tools|permissions?):/im.test(text)) gains.add('permission')
      }
    }
    if (gains.size) risks.push(clean(id) + ' gained ' + [...gains].join(', '))
  }
  const result = await run(manifest, read, choices)
  const warnings = [...new Set([...omitted, ...(result.skipped ?? [])].map(clean))]
  report({ ...(risks.length || !old ? { risks } : {}), omitted: warnings })
  return received({ ...result, skipped: warnings })
}

export async function receive(action: string, id: string) {
  if (action === 'keep') {
    await client.keep(id)
    report({ held: readState('active')?.held.map(clean) })
    return { message: 'Kept ' + clean(id) + '.' }
  }
  const take = action === 'take' ? id : undefined
  return client.update(async (run) => {
    const next = await fetchSetup(folders())
    return apply(next, take ? { [take]: 'take' } : {}, run)
  }, take)
}

async function decide(rows: Preview[], interactive: boolean, args: string[], omitted: string[]) {
  const differences = rows.filter((row) => row.state === 'held')
  const choices: Choices = {}
  const tools = { '.codex/': 'Codex', '.claude/': 'Claude', '.gemini/': 'Gemini', '.config/opencode/': 'OpenCode' }
  const lines = rows.flatMap(({ id, state, differences }) => {
    const tool = Object.entries(tools).find(([root]) => id.startsWith(root))?.[1]
    const note = tool && !Bun.which(tool.toLowerCase()) ? ' · Install ' + tool : ''
    const skill = itemKind(id) === 'skill' ? ' · can run commands' : ''
    const action = {
      held: 'different',
      equal: 'same',
      waiting: 'keep mine',
      write: 'update',
      remove: 'remove',
      forget: 'keep mine'
    }[state]
    return [clean(id) + ' · ' + action + skill + note, ...(differences ?? []).map(clean)]
  })
  lines.push(...omitted.map(clean))
  if (interactive) p.note(lines.map((line) => wrap(line)).join('\n') || 'No items', 'Shared setup')
  let all = args.includes('--take-all') ? 'take' : 'keep'
  const options = [
    { value: 'keep', label: 'Keep mine' },
    { value: 'take', label: 'Take shared copies and back up mine' }
  ]
  if (interactive && differences.length)
    all = await answer(
      p.select({
        message: 'How should we handle the differences?',
        options: [...options, { value: 'each', label: 'Ask for each item' }]
      })
    )
  for (const row of differences) {
    let choice = all
    while (choice === 'each') {
      choice = await answer(
        p.select({
          message: wrap(clean(row.id)),
          options: row.incoming === undefined ? options : [...options, { value: 'diff', label: 'Show the difference' }]
        })
      )
      if (choice === 'diff') {
        const local = row.local?.split('\n') ?? []
        const incoming = row.incoming!.split('\n')
        let first = 0
        while (first < local.length && local[first] === incoming[first]) first++
        p.note(
          wrap(
            'Mine: ' +
              local.length +
              ' lines\nShared: ' +
              incoming.length +
              ' lines\n' +
              (first === local.length && first === incoming.length
                ? 'Same text, different permissions.'
                : 'First difference on line ' + (first + 1) + '.')
          ),
          'File comparison'
        )
        choice = 'each'
      }
    }
    choices[row.id] = choice === 'take' ? 'take' : 'keep'
  }
  return { choices, lines, differences: differences.map((r) => clean(r.id)) }
}

async function accounts() {
  if (existsSync(configPath())) return
  const { logins, tools, messages } = await detect()
  for (const msg of messages) p.log.info(wrap(msg))
  if (!logins.length) return p.log.info('Sign in on this machine, then run agent-ops setup.')
  const { picked, values } = await choose(logins, false)
  const changes = plan(picked, await leaders(tools), values)
  show(changes)
  return async () => {
    await setupAccounts(changes, values)
    await firstJob(picked)
  }
}

export function joinCommand(args: string[]) {
  return command(args, async (interactive) => {
    const codes = args.filter((a) => !['--yes', '--json', '--take-all', '--keep-all'].includes(a))
    if (codes.length !== 1 || (args.includes('--take-all') && args.includes('--keep-all')))
      throw new SyncError('Run agent-ops join <code> [--yes] [--keep-all | --take-all] [--json].')
    const { revision, hash, ...identity } = decode(codes[0])
    const prior = current()
    if (prior?.role === 'source') throw new SyncError('This is the source. Run agent-ops join <code> on a receiver.')
    if (prior && prior.setup !== identity.setup)
      throw new SyncError('Already joined another setup. Run agent-ops sync leave first.')
    const next: Setup = { ...identity, role: 'receiver', joined: { revision, hash } }
    checkKey(next)
    const paths = folders()
    const temp = mkdtempSync(join(tmpdir(), 'agent-ops-join-'))
    let deployed = false
    const warning = ' A read-only deploy key remains on GitHub. Remove it in Settings > Deploy keys.'
    const cleanup = () => rmSync(temp, { recursive: true, force: true })
    const stopped = () => {
      cleanup()
      if (deployed) console.error(warning)
    }
    process.once('exit', stopped)
    try {
      // A key that is already in place also lets a script join.
      const reuse = (!prior || prior.address === identity.address) && existsSync(join(paths.config, 'git'))
      if (!reuse) {
        const key = makeKey(join(temp, 'git'))
        if (!interactive && !args.includes('--yes') && !identity.address.startsWith('/'))
          throw new SyncError('Read access is needed. Run agent-ops join <code> in a terminal.')
        deployed = await access(identity.address, key, false, interactive)
      }
      const fetched = await fetchSetup({ ...paths, state: temp, config: reuse ? paths.config : temp }, next)
      const rows = await client.preview(fetched.manifest, fetched.read, interactive)
      const { choices, differences, lines } = await decide(rows, interactive, args, fetched.omitted)
      if (!interactive && !args.includes('--yes'))
        return {
          differences,
          applied: false,
          message:
            lines.join('\n') +
            '\nRun agent-ops join <code> --yes to keep differences or add --take-all to replace them.'
        }
      const setup = interactive ? await accounts() : undefined
      if (interactive && !(await answer(p.confirm({ message: 'Join this setup?', initialValue: false }))))
        throw new Cancelled()
      const { schedule, result } = await client.update(async (run) => {
        if (JSON.stringify(current()) !== JSON.stringify(prior))
          throw new SyncError('Setup changed. Run agent-ops join <code> again.')
        checkRevision(fetched.manifest, fetched.hash, next)
        if (!reuse) {
          checkParent(join(paths.config, 'git'))
          ensureDir(paths.config)
          chmodSync(paths.config, 0o700)
          for (const name of ['git', 'git.pub'])
            writeDurable(join(paths.config, name), readFileSync(join(temp, name), 'utf8'))
        }
        save(next)
        const schedule = timer(true)
        deployed = false
        return { schedule, result: await apply(fetched, choices, run) }
      })
      await setup?.()
      const names = interactive ? [] : rows.flatMap((row) => (row.differences ?? []).map(clean))
      return { ...result, differences, message: [...names, result.message + ' Sync runs ' + schedule + '.'].join('\n') }
    } catch (err) {
      if (deployed) {
        if (err instanceof Cancelled) throw new Cancelled(warning)
        throw new SyncError(
          (err instanceof SyncError ? err.message : 'Join failed. Run agent-ops join <code> again.') + warning
        )
      }
      throw err
    } finally {
      process.off('exit', stopped)
      cleanup()
    }
  })
}
