import { commandName } from './self'
import { finishUpgrade, showLinkNotice, update } from './update'
import { lstatSync } from 'node:fs'
import { accountCommand, AccountError, loadAccounts, configPath, recordPath, accountFiles } from './accounts'
import { probeModels, probeTcp } from './commands/probe'
import { SkipCandidate } from './adapters/types'
import { dataDir, pendingPath, primaryDataDir } from './paths'
import { buildVersion } from './build'
import { maybeLazyUpkeep } from './upkeep/lazy'

export type Handler = (args: string[]) => number | Promise<number>

const commands: Record<string, Handler> = {}

export function registerCommand(name: string, run: Handler): void {
  commands[name] = run
}

async function loadCommands(): Promise<void> {
  await import('./commands/pick')
  await import('./commands/run')
  await import('./commands/wait')
  await import('./commands/report')
  await import('./commands/status')
  await import('./commands/ack')
  await import('./commands/verdict')
  await import('./commands/hook')
  await import('./commands/upkeep')
  await import('./commands/benchmarks')
  await import('./commands/doctor')
  await import('./commands/incident')
  await import('./commands/usage')
  await import('./commands/insights')
}

function usage(): string {
  const names = [...Object.keys(commands), 'setup', 'sync', 'join'].sort().join('|')
  return `usage: ${commandName} <command> [options]\ncommands: ${names}`
}

async function main(): Promise<number> {
  const argv = process.argv.slice(2)
  if (!argv[0]?.startsWith('__') && !['self-check', 'hook', 'upkeep'].includes(argv[0]) && !argv.includes('--auto'))
    showLinkNotice()
  if (argv[0] === 'sync') return (await import('./commands/sync')).sync(argv.slice(1))
  if (argv[0] === 'join') return (await import('./commands/join')).joinCommand(argv.slice(1))
  if (argv[0] === 'setup') return (await import('./setup')).setup(argv.slice(1))
  if (argv[0] && !argv[0].startsWith('__') && argv[0] !== 'self-check')
    await (await import('./sync/timer')).maybeLazySync()
  if (
    !process.env.FANOUT_DEPTH && // A worker gets its own refusal below.
    (!argv.length || ['run', 'pick', 'upkeep'].includes(argv[0])) &&
    !lstatSync(configPath(), { throwIfNoEntry: false }) &&
    (lstatSync(pendingPath(), { throwIfNoEntry: false }) ||
      ((!argv.length ||
        !lstatSync(primaryDataDir(), { throwIfNoEntry: false }) ||
        lstatSync(recordPath(), { throwIfNoEntry: false })) &&
        !(await import('./setup')).history()))
  ) {
    accountFiles([], true)
    if (!argv.length) (await import('./setup/screen')).start()
    console.error('Run agent-ops setup to create config.toml on this machine.')
    return 2
  }
  if (argv[0] === '__query') return (await import('./duckdb')).runQuery()
  if (argv[0]?.startsWith('__probe-')) loadAccounts()
  if (argv[0] === '__probe-tcp') return probeTcp(Number(argv[1]), Number(argv[2]))
  if (argv[0] === '__probe-models') return probeModels()
  if (argv[0] === 'self-check') {
    try {
      dataDir(true)
      const catalog = (await import('./catalog')).loadCatalog()
      // A broken private catalog is the user's to fix. It says nothing about this version.
      if (!catalog.fatal && !catalog.rows.length) throw Error()
      const { readEvents } = await import('./events')
      readEvents(0)
      const { DuckDBInstance } = await import('@duckdb/node-api')
      using db = await DuckDBInstance.create(':memory:', { threads: '1' })
      finishUpgrade()
      console.log('Self-check passed.')
      return 0
    } catch {
      console.error('Self-check failed.')
      return 1
    }
  }
  registerCommand('account', accountCommand)
  registerCommand('update', update)
  await loadCommands()
  if (argv.length === 0) {
    console.error(usage())
    return 2
  }
  const [name, ...given] = argv
  // claude-fanout was renamed openrouter-fanout (2026-11-19): it runs OpenRouter
  // models through CLIProxyAPI, not Claude. The old name keeps working.
  let renamed = false
  const rest = given.map((a, i) => {
    if (!['pick', 'run'].includes(name) || !['--model', '--expect', '--harness'].includes(given[i - 1])) return a
    if (a === 'claude-fanout') {
      renamed = true
      return 'openrouter-fanout'
    }
    if (a.startsWith('claude-fanout/')) {
      renamed = true
      return `openrouter-fanout/${a.slice('claude-fanout/'.length)}`
    }
    return a
  })
  if (renamed) console.error('NOTE claude-fanout was renamed openrouter-fanout; use the new name')
  if (name === '--version' || name === '-V') {
    console.log(`${commandName} ${buildVersion()}`)
    return 0
  }
  const cmd = commands[name]
  if (!cmd) {
    console.error(usage())
    return 2
  }
  if (name !== 'account' && name !== 'update') {
    try {
      loadAccounts()
    } catch (err) {
      await maybeLazyUpkeep(true)
      if (name === 'hook') return 0
      if (
        err instanceof AccountError &&
        ['report', 'status', 'incident', 'wait', 'ack', 'verdict', 'insights'].includes(name)
      ) {
        console.error('REFUSED ' + err.message)
        return cmd(rest)
      }
      throw err
    }
    if (name !== 'upkeep') await maybeLazyUpkeep()
  }
  return await cmd(rest)
}

// No top-level await here: the bundled single-file copy wraps every module
// in a sync initializer, and the command modules import this one, so a
// top-level await deadlocks the bundle. main() is async either way.
main().then(
  (code) => process.exit(code),
  async (err) => {
    if (err instanceof AccountError) {
      console.error('REFUSED ' + err.message)
      process.exit(2)
    }
    if (err instanceof SkipCandidate) {
      console.error(err.message)
      process.exit(1)
    }
    console.error(err)
    // A crash inside fanout is itself an incident: record it for the post-mortem.
    try {
      const { recordIncident } = await import('./commands/incident')
      await import('./commands/usage')
      await import('./commands/insights')
      const msg = err instanceof Error ? err.message : String(err)
      recordIncident({
        title: `fanout crashed: ${msg.slice(0, 120)}`,
        what: `argv: ${process.argv.slice(2).join(' ')}\n${err instanceof Error && err.stack ? err.stack : msg}`,
        kind: 'tooling',
        severity: 'high',
        source: 'fanout'
      })
    } catch {
      // recording never hides the original error
    }
    process.exit(1)
  }
)
