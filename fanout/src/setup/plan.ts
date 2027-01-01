import { existsSync, lstatSync, readFileSync, readlinkSync, realpathSync, statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { accountFiles, AccountError, configPath, recordPath, secretsFile, type Account } from '../accounts'
import { homeDir, appDir, primaryDataDir } from '../paths'
import { manual, mergeSettings, sameTarget } from './merge'
import { mainHome, type Tool } from './detect'

export const short = (p: string) => (p.startsWith(homeDir() + '/') ? '~' + p.slice(homeDir().length) : p)
const hash = (text: string | Buffer) => new Bun.CryptoHasher('sha256').update(text).digest('hex')
export const fileState = (text: string | Buffer, mode = 0o600) => 'file:' + mode + ':' + hash(text)
export function inspect(path: string) {
  const stat = lstatSync(path, { throwIfNoEntry: false })
  if (!stat) return 'missing'
  if (stat.isSymbolicLink()) return 'link:' + readlinkSync(path)
  if (stat.isFile()) return fileState(readFileSync(path), stat.mode & 0o777)
  return 'other:' + stat.mode
}

export type Change = {
  path: string
  kind: 'secret' | 'link' | 'backup' | 'settings' | 'config' | 'record'
  before: string
  after: string
  action: string
  conflict?: string
}
export interface Plan {
  accounts: string[]
  agents: Tool[]
  paid: string[]
  edits: string[][]
  files: Change[]
  keys: string[]
}

function add(a: Account) {
  const args = ['add', a.agent, '--id', a.id]
  for (const k of ['home', 'token', 'name'] as const) if (a[k]) args.push('--' + k, a[k])
  if (a.reserve) args.push('--reserve')
  if (a.paid) args.push('--paid')
  return args
}

export function secretText(path: string, values: Record<string, string>) {
  let text = existsSync(path) ? readFileSync(path, 'utf8') : ''
  for (const [key, value] of Object.entries(values)) {
    const pattern = new RegExp('^[ \\t]*(?:export[ \\t]+)?' + key + '[ \\t]*=.*$', 'm')
    if (pattern.test(text)) text = text.replace(pattern, () => key + '=' + value)
    else text += (text && !text.endsWith('\n') ? '\n' : '') + key + '=' + value + '\n'
  }
  return text
}

export function skillPath(claude: boolean) {
  return join(claude ? mainHome('claude') : join(homeDir(), '.agents'), 'skills/fanout')
}
export const settingsPath = () => join(mainHome('claude'), 'settings.json')

export function skillInstalled(path: string) {
  if (!lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink()) return false
  const target = resolve(dirname(path), readlinkSync(path))
  if (
    sameTarget(target, join(appDir(), 'skill')) ||
    sameTarget(target, join(homeDir(), '.local/lib/agent-ops/fanout/current/skill'))
  )
    return true
  return existsSync(join(target, 'SKILL.md')) && existsSync(join(realpathSync(target), '../fanout'))
}

function linkedHooks(path: string) {
  try {
    if (!statSync(path).isFile()) return false
    const text = readFileSync(path, 'utf8')
    return mergeSettings(text) === text
  } catch {
    return false
  }
}

export function plan(selected: Account[], agents: Tool[], values: Record<string, string>): Plan {
  const edits = selected.map(add)
  const files: Change[] = []
  const change = (kind: Change['kind'], path: string, after: string, action: string, conflict?: string) => {
    const before = inspect(path)
    if (files.some((f) => resolve(f.path) === resolve(path)))
      throw new AccountError('Choose separate paths for setup files.')
    files.push({
      kind,
      path,
      before,
      after: conflict ? before : after,
      action: conflict || before === after ? 'Keep' : action,
      conflict
    })
  }
  const keys = Object.keys(values)
  if (keys.length) {
    const path = existsSync(configPath())
      ? secretsFile()
      : (process.env.FANOUT_SECRETS ?? join(homeDir(), '.config/agent-ops/secrets.env'))
    if (!['file', 'missing'].includes(inspect(path).split(':')[0]))
      throw new AccountError(`${short(path)}: use a regular secrets file`)
    change('secret', path, fileState(secretText(path, values)), existsSync(path) ? 'Update' : 'Create')
  }
  for (const claude of [true, false]) {
    if (!agents.some((a) => (a === 'claude') === claude)) continue
    const path = skillPath(claude)
    const before = inspect(path)
    const target = join(appDir(), 'skill')
    const keep = skillInstalled(path)
    change(
      'link',
      path,
      keep ? before : 'link:' + target,
      'Link to ' + short(target),
      !keep && before !== 'missing'
        ? 'Already in use. Move it aside and link this path to ' + short(target) + ' by hand.'
        : undefined
    )
  }
  if (agents.includes('claude')) {
    const path = settingsPath()
    const state = inspect(path)
    const old = state.startsWith('file:') ? readFileSync(path, 'utf8') : undefined
    const merged = state === 'missing' ? mergeSettings('{\n}\n') : old === undefined ? undefined : mergeSettings(old)
    if (old !== undefined && merged !== undefined && merged !== old) {
      const backup = join(primaryDataDir(), 'backups', 'settings-' + hash(old).slice(0, 16) + '.json')
      if (!['missing', fileState(old)].includes(inspect(backup)))
        throw new AccountError('Backup path in use. Move ' + short(backup) + ' aside.')
      change('backup', backup, fileState(old), 'Back up to')
    }
    change(
      'settings',
      path,
      merged === undefined ? state : fileState(merged, state === 'missing' ? 0o600 : Number(state.split(':')[1])),
      'Add hooks',
      merged === undefined && !(state.startsWith('link:') && linkedHooks(path)) ? manual() : undefined
    )
  }
  const next = accountFiles(edits, true)
  change('config', configPath(), fileState(next.text), existsSync(configPath()) ? 'Update' : 'Create')
  change('record', recordPath(), fileState(next.bindings), existsSync(recordPath()) ? 'Update' : 'Create')
  return {
    accounts: selected.map((a) => a.id),
    agents,
    paid: selected.filter((a) => a.paid).map((a) => a.id),
    edits,
    keys,
    files
  }
}

// Never serialize the private plan for display.
export function summary(p: Plan) {
  return {
    accounts: p.accounts,
    agents: p.agents,
    paid: p.paid,
    files: p.files.map(({ path, action, conflict }) => ({ path: short(path), action, conflict }))
  }
}
