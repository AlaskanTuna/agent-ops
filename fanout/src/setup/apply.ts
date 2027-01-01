import { existsSync, mkdirSync, readFileSync, symlinkSync, unlinkSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { accountFiles, AccountError, checkJobs, configPath, locked, recordPath } from '../accounts'
import { appDir, pendingPath } from '../paths'
import { writeDurable } from '../durable'
import { mergeSettings } from './merge'
import { fileState, inspect, secretText, short, type Plan } from './plan'

export function pending(state = inspect(pendingPath())): Plan | undefined | null {
  const path = pendingPath()
  if (state === 'missing') return
  try {
    if (state.startsWith(`file:${0o600}:`)) {
      const p = JSON.parse(readFileSync(path, 'utf8'))
      if (p.files?.at(-1)?.kind === 'record') return p
    }
  } catch {
    // Never include contents or a parser message.
  }
  return null
}

export function discard(state: string) {
  locked(() => {
    if (inspect(pendingPath()) !== state)
      throw new AccountError('Another setup changed this machine. Run agent-ops setup again.')
    // Keep routing closed even if the new setup is cancelled before choosing accounts.
    if (!existsSync(configPath()) && inspect(recordPath()) === 'missing') writeDurable(recordPath(), '{}\n')
    unlinkSync(pendingPath())
  })
}

export function resumeProblem(p: Plan | null | undefined) {
  if (p === null) return short(pendingPath()) + ' is damaged.'
  if (!p) return
  for (const f of p.files) {
    const current = inspect(f.path)
    if (current !== f.before && current !== f.after) return short(f.path) + ' changed.'
  }
  // The rest of the plan must still produce what the user accepted.
  const waiting = (kind: string) => p.files.find((f) => f.kind === kind && inspect(f.path) !== f.after)
  const config = waiting('config')
  const settings = waiting('settings')
  try {
    if (config && fileState(accountFiles(p.edits, true).text) !== config.after) return 'The accounts changed.'
  } catch (err) {
    return err instanceof AccountError ? err.message : 'The accounts changed.'
  }
  if (settings) {
    const text = mergeSettings(settings.before === 'missing' ? '{\n}\n' : readFileSync(settings.path, 'utf8'))
    if (text === undefined || fileState(text, Number(settings.after.split(':')[1])) !== settings.after)
      return short(settings.path) + ' needs a new plan.'
  }
}

export function needsToken(p: Plan) {
  const f = p.files.find((f) => f.kind === 'secret')
  return f && inspect(f.path) !== f.after
}

export async function apply(p: Plan, values: Record<string, string>, resume = false) {
  const { reapStaleLeases } = await import('../reaper')
  await reapStaleLeases()
  locked(() => {
    checkJobs()
    if (JSON.stringify(pending()) !== JSON.stringify(resume ? p : undefined))
      throw new AccountError('Another setup changed this machine. Run agent-ops setup again.')
    const changed = (path: string): never => {
      throw new AccountError(short(path) + ' changed. Check the file and run agent-ops setup again.')
    }
    const todo = p.files.filter((f) => {
      const current = inspect(f.path)
      if (current !== f.before && !(resume && current === f.after)) changed(f.path)
      return current !== f.after
    })
    const next = accountFiles(todo.some((f) => f.kind === 'config') ? p.edits : [], true)
    // Rebuild private contents locally, including on replay. Only fingerprints
    // and the account arguments go in the journal.
    let refresh = false
    const writes = todo.map((f) => {
      const mode = Number(f.after.split(':')[1])
      let text: string | undefined
      switch (f.kind) {
        case 'secret':
          text = secretText(f.path, values)
          // A new setup-token invocation may return a different token. Only
          // refresh its expected digest while the original file is unchanged.
          if (resume && p.keys.every((key) => values[key])) {
            f.after = fileState(text)
            refresh = true
          }
          break
        case 'backup':
          text = readFileSync(p.files.find((change) => change.kind === 'settings')!.path, 'utf8')
          break
        case 'settings':
          text = mergeSettings(f.before === 'missing' ? '{\n}\n' : readFileSync(f.path, 'utf8'))
          break
        case 'config':
          text = next.text
          break
        case 'record':
          text = next.bindings
          break
        case 'link':
          return () => symlinkSync(join(appDir(), 'skill'), f.path)
      }
      if (text === undefined || fileState(text, mode) !== f.after) return changed(f.path)
      return () => writeDurable(f.path, text, mode)
    })
    if (!resume || refresh) writeDurable(pendingPath(), JSON.stringify(p))
    for (const [i, f] of todo.entries()) {
      const current = inspect(f.path)
      if (current === f.after) continue
      if (current !== f.before) changed(f.path)
      mkdirSync(dirname(f.path), { recursive: true, mode: 0o700 })
      writes[i]()
    }
    unlinkSync(pendingPath())
  })
}
