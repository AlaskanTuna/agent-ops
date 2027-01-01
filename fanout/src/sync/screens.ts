import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { DAY_MS, nowMs } from '../clock'
import { writeDurable } from '../durable'
import { stateDir } from './state'
import * as p from '@clack/prompts'
import { wrap } from '../setup/screen'
import { scrubText } from '../scrub'
import { SyncError } from './types'
import { publicKey } from './trust'

export function clean(text: string) {
  return scrubText(
    text
      .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, '')
      .replace(/\b(?:github_pat_|gh[orsu]_)[\w-]{16,}|\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g, '[secret]'),
    300
  )
}

export class Cancelled extends Error {}
export async function answer<T>(prompt: Promise<T | symbol>) {
  const value = await prompt
  if (p.isCancel(value)) throw new Cancelled()
  return value as Exclude<T, symbol>
}

export async function command(
  args: string[],
  work: (interactive: boolean) => Promise<{ message: string } & Record<string, unknown>>
) {
  const json = args.includes('--json')
  const interactive = !!(process.stdin.isTTY && process.stdout.isTTY && !json && !args.includes('--yes'))
  try {
    const result = await work(interactive)
    if (json) console.log(JSON.stringify(result))
    else if (interactive) p.outro(result.message)
    else console.log(result.message)
    return 0
  } catch (err) {
    if (err instanceof Cancelled) {
      p.cancel('Nothing was changed.' + err.message)
      return 0
    }
    const error =
      err instanceof SyncError ? err.message : 'Cannot access sync files. Check permissions and run agent-ops sync.'
    if (json) console.log(JSON.stringify({ error }))
    else console.error(error)
    return 2
  }
}

export function gh(...args: string[]) {
  try {
    const r = Bun.spawnSync(['gh', ...args], {
      stdin: 'ignore',
      stderr: 'ignore',
      timeout: 30000,
      env: { ...process.env, GH_HOST: 'github.com', GH_PROMPT_DISABLED: '1' }
    })
    if (r.success) return r.stdout.toString().trim()
  } catch {}
}

export function github(url: string) {
  return /^(?:git@github\.com:|(?:https:\/\/|ssh:\/\/(?:git@)?)github\.com(?::\d+)?\/)([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/i.exec(
    url
  )?.[1]
}

export function deploy(repo: string, key: string, write = false) {
  return (
    gh(
      'api',
      '--method',
      'POST',
      'repos/' + repo + '/keys',
      '-f',
      'title=agent-ops ' + key.slice(-10),
      '-f',
      'key=' + publicKey(key),
      '-F',
      'read_only=' + !write
    ) !== undefined
  )
}

export async function access(url: string, key: string, write: boolean, interactive: boolean) {
  if (url.startsWith('/')) return false
  const repo = github(url)
  if (repo && deploy(repo, key, write)) return true
  if (!interactive)
    throw new SyncError(
      'Cannot set up repository access. Run fanout ' +
        (write ? 'sync init <address>' : 'join <code>') +
        ' in a terminal.'
    )
  const host = url.startsWith('git@') ? url.slice(4).split(':')[0] : new URL(url).hostname
  const where = repo ? 'https://github.com/' + repo + '/settings/keys' : 'the repository on ' + host
  const message =
    repo && !write
      ? `Run this on the source:\nfanout sync allow '${key}'`
      : wrap(`Add this ${write ? 'write' : 'read-only'} deploy key to ${where}.`) + '\n' + key
  p.log.info(message)
  if (!(await answer(p.confirm({ message: 'Is the key in place?' })))) throw new Cancelled()
  return !!repo
}

export function removalWarning(ids: string[]) {
  return ids.length + ' removed: ' + ids.join(', ') + '. Run agent-ops sync now to remove them everywhere'
}

interface Notices {
  removed?: string[]
  held?: string[]
  risks?: string[]
  omitted?: string[]
  failed?: number
  problem?: string
}
const noticeFile = () => join(stateDir(), 'alerts.json')
function notices(): Notices {
  const file = noticeFile()
  try {
    const value = JSON.parse(readFileSync(file, 'utf8'))
    if (value && typeof value === 'object' && !Array.isArray(value)) return value
  } catch {}
  // A damaged file only loses old notices. The next run writes new ones.
  return {}
}
export function report(update: Notices) {
  const prior = notices()
  const next = { ...prior, ...update }
  if (update.risks?.length) next.risks = [...new Set([...(prior.risks ?? []), ...update.risks])]
  writeDurable(noticeFile(), JSON.stringify(next))
  return next
}

export function failure(error: unknown) {
  const message =
    error instanceof SyncError ? error.message : 'Sync failed. Check permissions and run agent-ops sync now.'
  if (/Git (fetch|ls-remote) failed/i.test(message)) {
    const now = nowMs()
    report({ failed: Math.min(notices().failed ?? now, now), problem: undefined })
  } else report({ problem: clean(message), failed: undefined })
}

export function syncLines(now: number, full = false) {
  try {
    const { held: all = [], removed = [], risks = [], omitted = [], failed, problem } = notices()
    const warning = removed.length ? removalWarning(removed.map(clean)) : undefined
    const held = all.filter((item) => item !== warning)
    const lines = []
    if (full) lines.push(...held.map((id) => 'Held: ' + id))
    else if (held.length) lines.push(held.length + ' held: ' + held.join(', ') + ' (agent-ops sync)')
    if (problem) lines.push(problem)
    if (failed !== undefined && now - failed >= 2 * DAY_MS)
      lines.push('Cannot fetch for two days. Run agent-ops sync now.')
    const messages = [...lines, ...risks].map(clean)
    if (warning) messages.unshift(warning)
    if (full) return [...messages, ...omitted.map(clean)]
    return messages.map((s) => 'SYNC ' + s).slice(0, 10)
  } catch {
    return ['SYNC Cannot read notices. Run agent-ops sync now.']
  }
}
