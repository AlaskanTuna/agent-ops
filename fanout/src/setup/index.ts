import { commandName } from '../self'
import { existsSync, lstatSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import * as p from '@clack/prompts'
import { AccountError, accounts, accountCommand, accountFiles, configPath, readAccounts, recordPath } from '../accounts'
import { homeDir, pendingPath, primaryDataDir } from '../paths'
import { stateDir } from '../sync/state'
import { apply, discard, needsToken, pending, resumeProblem } from './apply'
import { detect, safe } from './detect'
import { setupFiles } from './merge'
import { menu } from './menu'
import { inspect, plan, summary } from './plan'
import { ask, cancel, choose, done, firstJob, hidden, intro, leaders, show, wrap } from './screen'

export function history() {
  const dir = join(primaryDataDir(), 'events')
  return existsSync(dir) && readdirSync(dir).some((f) => f.endsWith('.jsonl') && statSync(join(dir, f)).size > 0)
}

async function finish(list: Parameters<typeof firstJob>[0]) {
  await firstJob(list)
  if (
    Bun.which('git') &&
    Bun.which('ssh-keygen') &&
    !existsSync(join(stateDir(), 'setup.json')) &&
    (await ask(p.confirm({ message: 'Share this setup with other machines?', initialValue: false }), true))
  ) {
    return (await import('../commands/sync')).sync(['init'])
  }
  done()
  return 0
}

export async function setup(args: string[]) {
  const yes = args.includes('--yes')
  const json = args.includes('--json')
  const interactive = !yes && !json && process.stdin.isTTY && process.stdout.isTTY
  const output = (message: string, result: object = {}, code = 0) => {
    if (json) console.log(JSON.stringify({ ...result, ...(code ? { error: message } : { message }) }))
    else if (code) console.error(wrap(message))
    else console.log(wrap(message))
    return code
  }
  let restart = args.includes('--restart')
  if ((restart && !yes) || args.some((a) => !['--yes', '--json', '--restart'].includes(a)))
    return output(`usage: ${commandName} setup [--yes [--restart]] [--json]`, {}, 2)
  const spinner = interactive ? p.spinner() : undefined
  try {
    if (setupFiles().some((path) => !statSync(path, { throwIfNoEntry: false })?.isFile()))
      return output('Setup needs the installed skill and hook files. Run install.sh first.', {}, 2)
    if (interactive) intro()
    const state = inspect(pendingPath())
    const previous = restart ? undefined : pending(state)
    const problem = resumeProblem(previous)
    const missing = previous && needsToken(previous)
    if (problem || missing) {
      const message = problem ?? 'The pending setup needs the key again.'
      if (!interactive)
        return output(
          message + '\nRun agent-ops setup in a terminal or run agent-ops setup --yes --restart.',
          previous ? summary(previous) : {},
          json && !yes ? 0 : 2
        )
      if (problem) {
        p.log.warn(wrap(problem))
        if (
          !(await ask(
            p.confirm({ message: 'Start over? Files already written will stay.', initialValue: false }),
            true
          ))
        )
          cancel(true)
        restart = true
      } else {
        restart = await ask(
          p.select({
            message,
            options: [
              { value: false, label: 'Enter the key again' },
              { value: true, label: 'Start over' }
            ]
          }),
          true
        )
      }
    }
    if (!interactive && !yes && !json)
      return output(
        'Run agent-ops setup in a terminal. For an agent, preview with agent-ops setup --json or apply with agent-ops setup --yes --json.',
        {},
        2
      )
    if (restart && state !== 'missing') discard(state)
    if (previous && !restart) {
      const view = summary(previous)
      if (json && !yes) return output('Setup is pending.', view)
      const values: Record<string, string> = {}
      if (missing) {
        for (const key of previous.keys) {
          const args = previous.edits.find((args) => args.includes(key))
          const home = args?.includes('--home') ? args[args.indexOf('--home') + 1] : undefined
          values[key] = await hidden(key, args?.[1] === 'claude', home?.replace(/^~\//, homeDir() + '/'), true)
        }
      }
      await apply(previous, values, true)
      if (!interactive) return output('This machine is ready', { ...view, applied: true })
      p.log.success('Finished setting up this machine')
      readAccounts(true)
      return await finish(accounts())
    }
    if (lstatSync(configPath(), { throwIfNoEntry: false })) {
      readAccounts(true)
      if (interactive) return await menu()
      return output('This machine is set up', { accounts: accounts().map((a) => a.id), files: [], applied: false })
    }
    accountFiles([], true)
    if (!existsSync(recordPath()) && history()) {
      const message =
        'This machine has a job history and no config. Run agent-ops account adopt to keep its accounts and paid permissions.'
      if (!interactive) return output(message, { files: [] }, yes ? 2 : 0)
      p.log.warn(wrap(message))
      if (await ask(p.confirm({ message: 'Run agent-ops account adopt?', initialValue: false })))
        return await accountCommand(['adopt'])
      cancel(false, 0)
    }
    spinner?.start('Looking for your coding agents')
    const { logins, tools, messages } = await detect()
    const found =
      'Found ' +
      tools.length +
      ' coding agent' +
      (tools.length === 1 ? '' : 's') +
      (tools.length === 1 && logins.length === 1
        ? ''
        : ', ' + logins.length + ' account' + (logins.length === 1 ? '' : 's'))
    spinner?.stop(found)
    if (!json) for (const m of messages) interactive ? p.log.warn(wrap(m)) : console.log(wrap(m))
    const defaults = logins.filter(safe)
    if (!(interactive ? logins : defaults).length)
      return output(
        'No safe account found. Run agent-ops setup in a terminal.',
        { accounts: [], agents: tools, files: [], messages },
        json && !yes ? 0 : 2
      )
    const saved = previous && !missing ? previous : undefined
    const { picked, values } = interactive ? await choose(logins, false, saved) : { picked: defaults, values: {} }
    const agents = interactive ? await leaders(tools) : tools
    const changes = plan(picked, agents, values)
    const view = { ...summary(changes), messages }
    if (json && !yes) return output('Ready to set up', view)
    if (!json) show(changes)
    if (yes && changes.files.some((f) => f.conflict))
      return output('Resolve the conflicts and run agent-ops setup again.', view, 2)
    if (interactive && !(await ask(p.confirm({ message: 'Set up this machine?' })))) cancel(false, 0)
    spinner?.start('Setting up')
    await apply(changes, values)
    if (!interactive) return output('This machine is ready', { ...view, applied: true })
    spinner?.stop('This machine is ready')
    return await finish(picked)
  } catch (err) {
    spinner?.clear()
    return output(
      err instanceof AccountError
        ? err.message
        : 'Setup could not read or write a file. Check permissions and run agent-ops setup again.',
      {},
      2
    )
  }
}
