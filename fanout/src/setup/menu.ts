import { readState } from '../sync/state'
import * as p from '@clack/prompts'
import { accounts, accountCommand, accountHome, type Account } from '../accounts'
import { runDoctor } from '../upkeep/doctor'
import { apply } from './apply'
import { detect, freeId, names } from './detect'
import { plan, skillInstalled, skillPath, summary } from './plan'
import { ask, cancel, choose, firstJob, hidden, wrap } from './screen'

async function change(list: Account[]) {
  const id = await ask(
    p.select({
      message: 'Add or remove an account?',
      options: [
        { value: '', label: 'Add an account' },
        ...list.map((a) => ({ value: a.id, label: 'Remove ' + (a.name ?? a.id) }))
      ]
    })
  )
  if (id) {
    if (
      await ask(
        p.confirm({
          message: wrap('Remove ' + id + '? Your login and history stay on this machine.'),
          initialValue: false
        })
      )
    )
      await accountCommand(['remove', id])
    return
  }
  const { logins, messages } = await detect()
  for (const m of messages) p.log.info(wrap(m))
  const available = logins.filter(
    (a) => !list.some((b) => b.id === a.id || (a.home && accountHome(a) === accountHome(b)))
  )
  if (!available.length) return p.log.info(wrap('No new accounts found. Sign in, then run agent-ops setup again.'))
  const { picked, values } = await choose(available, true)
  const changes = plan(picked, [], values)
  p.note(
    summary(changes)
      .files.map((f) => wrap(f.action + ' ' + f.path))
      .join('\n'),
    'Add accounts'
  )
  if (!(await ask(p.confirm({ message: wrap('Add ' + changes.accounts.join(', ') + '?') })))) cancel(false, 0)
  await apply(changes, values)
}

async function paid(list: Account[]) {
  const options = [
    { value: 'meta', label: 'Meta', token: 'META_MODEL_API_KEY' },
    { value: 'omp', label: 'Anthropic via OMP', token: 'ANTHROPIC_API_KEY' }
  ].filter((o) => !list.some((a) => a.agent === o.value))
  if (!options.length) return p.log.info('These accounts are already set up.')
  const id = await ask(p.select({ message: 'Which pay-as-you-go account?', options }))
  const selected = options.find((o) => o.value === id)!
  const key = await hidden(selected.token, false)
  const account: Account = {
    agent: id === 'meta' ? 'meta' : 'omp',
    id: freeId(id === 'meta' ? 'meta' : 'omp', id, selected.token),
    name: selected.label,
    token: selected.token,
    paid: true
  }
  const changes = plan([account], [], { [selected.token]: key })
  p.note(
    summary(changes)
      .files.map((f) => wrap(f.action + ' ' + f.path))
      .join('\n'),
    'Paid account'
  )
  if (
    !(await ask(
      p.confirm({ message: wrap('Allow ' + selected.label + ' to spend money on API jobs?'), initialValue: false })
    ))
  )
    cancel(false, 0)
  await apply(changes, { [selected.token]: key })
}

export async function menu() {
  const list = accounts()
  const agents = []
  try {
    if (skillInstalled(skillPath(true))) agents.push('Claude Code')
  } catch {
    // CLAUDE_CONFIG_DIR points outside the home folder.
  }
  if (skillInstalled(skillPath(false))) {
    for (const tool of ['codex', 'agy', 'opencode'] as const) if (Bun.which(tool)) agents.push(names[tool])
  }
  p.note(
    wrap(
      'Accounts    ' +
        (list.map((a) => a.id + (a.paid ? ' (paid)' : '')).join(', ') || 'none') +
        '\nAgents      ' +
        (agents.join(', ') || 'none')
    ),
    'This machine is set up'
  )
  const shared = readState('setup')
  const action = await ask(
    p.select({
      message: 'What do you want to change?',
      options: [
        { value: 'account', label: 'Add or remove an account' },
        { value: 'paid', label: 'Add a pay-as-you-go provider', hint: 'needs an API key' },
        { value: 'test', label: 'Run the test job' },
        { value: 'doctor', label: 'Check for problems' },
        { value: 'share', label: shared ? 'Check sync' : 'Share this setup' },
        { value: 'exit', label: 'Nothing, exit' }
      ]
    })
  )
  if (action === 'share') return (await import('../commands/sync')).sync(shared ? [] : ['init'])
  if (action === 'account') await change(list)
  if (action === 'paid') await paid(list)
  if (action === 'test') await firstJob(list)
  if (action === 'doctor') {
    for (const c of await runDoctor()) p.log.message(wrap(c.level + ' ' + c.name + ' · ' + c.detail))
  }
  p.outro('Done')
  return 0
}
