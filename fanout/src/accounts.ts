import { commandName } from './self'
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  statSync,
  unlinkSync,
  writeFileSync
} from 'node:fs'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { proxyDir } from './adapters/proxy'
import { writeDurable } from './durable'
import { readStartTicks } from './exec'
import { isStale } from './lease'
import { homeDir, primaryDataDir, runDir, usingFallbackDir, pendingPath } from './paths'

export const agents = [
  'codex',
  'claude',
  'agy',
  'opencode',
  'meta',
  'river',
  'openrouter-fanout',
  'modelscope',
  'omp'
] as const
export type Agent = (typeof agents)[number]
interface Binding {
  agent: Agent
  home?: string
  token?: string
}
interface Settings extends Binding {
  name?: string
  alias?: string
  reserve?: boolean
  paid?: boolean
}
export interface Account extends Settings {
  id: string
}
interface Config {
  version: number
  secrets?: string
  model_tests?: boolean
  accounts: Record<string, Settings>
}

const builtIn: Config = {
  version: 1,
  secrets: '~/.config/tolong/secrets.env',
  model_tests: true,
  accounts: {
    codex: { agent: 'codex', home: '~/.codex', name: 'Codex' },
    codex2: { agent: 'codex', home: '~/.codex-2', name: 'Codex 2' },
    agy: { agent: 'agy', name: 'AGY' },
    opencode: { agent: 'opencode', name: 'OpenCode', paid: true },
    meta: { agent: 'meta', name: 'Meta', token: 'META_MODEL_API_KEY', paid: true },
    river: { agent: 'river', name: 'River', paid: true },
    'openrouter-fanout': { agent: 'openrouter-fanout', name: 'OpenRouter', paid: true },
    modelscope: { agent: 'modelscope', name: 'ModelScope', paid: true },
    omp: { agent: 'omp', name: 'OMP', paid: true },
    claude2: {
      agent: 'claude',
      home: '~/.claude-2',
      name: 'Claude 2',
      token: 'CLAUDE2_OAUTH_TOKEN',
      alias: 'cc2',
      reserve: true
    },
    claude: {
      agent: 'claude',
      home: '~/.claude',
      name: 'Claude',
      token: 'CLAUDE_OAUTH_TOKEN',
      alias: 'cc',
      reserve: true
    }
  }
}

const idPattern = /^[a-z][a-z0-9-]{0,31}$/
const variable = /^[A-Z][A-Z0-9_]*$/
export const configPath = () => join(homeDir(), '.config/agent-ops/config.toml')
export const recordPath = () => join(primaryDataDir(), 'accounts.json')
const expand = (p: string) => (p.startsWith('~/') ? homeDir() + p.slice(1) : p)
const defaults = new Map(Object.entries(builtIn.accounts))
let config = builtIn
type RecordEntry = Binding & { retired?: boolean }
let record = new Map<string, RecordEntry>()

export class AccountError extends Error {}
class BusyError extends AccountError {}

export function accounts(): Account[] {
  return Object.entries(config.accounts).map(([id, a]) => ({ id, ...a }))
}

export function builtinAccount(id: Agent): Account {
  return { id, ...builtIn.accounts[id] }
}
// Keep the original display and bare-model order for the built-in list and its adoption.
export function legacyOrder(): boolean {
  const ids = Object.keys(config.accounts)
  return (
    ids.length === defaults.size &&
    [...defaults].every(([id, a], i) => ids[i] === id && !!a.reserve === !!config.accounts[id].reserve)
  )
}

export function workerFolder(a: Account): string {
  if (a.id === 'claude') return '.claude-main-fanout'
  if (a.id === 'claude2') return '.claude2-fanout'
  if (a.id === 'modelscope') return '.modelscope-fanout'
  if (a.id === a.agent) return '.claude-fanout'
  return `.fanout-${a.id}-fanout`
}

export function loginEnv(a: Account): Record<string, string> {
  const home = accountHome(a)
  if (!home) return {}
  return {
    HOME: home,
    XDG_CONFIG_HOME: join(home, '.config'),
    XDG_DATA_HOME: join(home, '.local/share'),
    XDG_STATE_HOME: join(home, '.local/state'),
    XDG_CACHE_HOME: join(home, '.cache')
  }
}

export function account(id: string): Account | undefined {
  if (!Object.hasOwn(config.accounts, id)) return
  return { id, ...config.accounts[id] }
}

export function accountHome(a: Binding): string | undefined {
  return a.home && expand(a.home)
}

export function loginHint(key: string, home: string | undefined, cmd: string): string {
  return home ? `${key}='${home.replaceAll("'", "'\\''")}' ${cmd}` : cmd
}

export function historicalAccount(id: string, agent?: unknown): Account | undefined {
  const a = account(id) ?? record.get(id) ?? defaults.get(id)
  if (typeof agent === 'string' && agents.includes(agent as Agent) && agent !== a?.agent)
    return { id, agent: agent as Agent }
  return a && { ...a, id }
}

export function agentOf(id: string): string {
  return historicalAccount(id)?.agent ?? id
}

export function modelTests(): boolean {
  return config.model_tests === true
}

export function configured(id: string): boolean {
  const a = account(id)
  if (!a) return config === builtIn
  return a.agent !== 'codex' || id === 'codex' || (!!a.home && existsSync(expand(a.home)))
}

export function probeIds(rows: { harness: string }[]): string[] {
  const ids =
    config === builtIn
      ? [
          ...rows.map((r) => r.harness),
          ...accounts()
            .filter((a) => a.id !== a.agent && a.agent === 'codex')
            .map((a) => a.id)
        ]
      : accounts().map((a) => a.id)
  return [...new Set(ids)].sort()
}

export function secretsFile(): string {
  return process.env.FANOUT_SECRETS ?? expand(config.secrets ?? '~/.config/agent-ops/secrets.env')
}

export function secret(name: string): string | undefined {
  const legacy = config.secrets === builtIn.secrets && process.env.FANOUT_SECRETS === undefined
  if (config.secrets === builtIn.secrets && name === 'OPENAI_API_KEY') {
    try {
      const key = readFileSync(join(homeDir(), '.config/tolong/omp-openai.key'), 'utf8').trim()
      if (key) return key
    } catch {
      // Legacy OMP falls back only to the environment.
    }
    return process.env[name] || undefined
  }
  if (process.env[name]) return process.env[name]
  try {
    const path =
      legacy && name === 'META_MODEL_API_KEY' ? (process.env.CC_META_SECRETS ?? secretsFile()) : secretsFile()
    for (const line of readFileSync(path, 'utf8').split('\n')) {
      const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/.exec(line)
      if (m?.[1] !== name) continue
      const value = m[2].replace(/^(['"])(.*)\1$/, '$2')
      if (value) return value
    }
  } catch {
    /* no secrets file */
  }
}

const damagedAuth = 'has a damaged auth.json. Restore the file or sign in again with codex login.'

export function codexLogin(a: Binding, legacy = config === builtIn) {
  const home = accountHome(a)!
  let store
  if (!legacy) {
    try {
      const settings = Bun.TOML.parse(readFileSync(join(home, 'config.toml'), 'utf8'))
      store = object(settings) && settings.cli_auth_credentials_store
      if (store === 'keyring') return 'unknown'
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') store = 'auto'
    }
  }
  try {
    const auth = JSON.parse(readFileSync(join(home, 'auth.json'), 'utf8'))
    if (!object(auth)) return legacy ? 'subscription' : 'damaged'
    // Codex follows auth_mode. A key can stay in the file after a ChatGPT sign-in.
    const mode = auth.auth_mode ?? (auth.OPENAI_API_KEY ? 'apikey' : 'chatgpt')
    if (mode === 'apikey') return 'apikey'
    return typeof mode === 'string' && mode.startsWith('chatgpt') ? 'subscription' : 'unknown'
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') return 'damaged'
  }
  // Legacy routing assumed a missing file was a subscription. Adoption grants only known API keys.
  return store === 'auto' ? 'unknown' : 'subscription'
}

export function needsPaid(a: Account, model?: string): boolean {
  switch (a.agent) {
    case 'claude':
    case 'agy':
      return false
    case 'opencode':
      return model !== undefined && !/^opencode\/[^/]+-free$|^opencode-go\/[^/]+$/.test(model)
    case 'codex':
      return codexLogin(a) !== 'subscription'
    default:
      return true
  }
}

export function paidBilling(id: string, model: string): boolean {
  const a = config !== builtIn && account(id)
  return !!a && needsPaid(a, model)
}

export function spendingRefusal(id: string, model?: string, noPaid = false): string | undefined {
  const a = account(id)
  if (!configured(id)) return 'is not configured'
  if (!a || !needsPaid(a, model)) return
  if (config !== builtIn && a.agent === 'codex' && codexLogin(a) === 'damaged') return damagedAuth
  if (config !== builtIn && !a.paid)
    return `needs paid = true. Allow with: agent-ops account add ${a.agent} --id ${id} --paid`
  if (noPaid) return 'costs money and --no-paid is set'
}

function readFile(path: string): string | undefined {
  try {
    if (!lstatSync(path).isFile()) throw Error()
    return readFileSync(path, 'utf8')
  } catch (e) {
    if (
      (e as NodeJS.ErrnoException).code === 'ENOENT' ||
      ((e as NodeJS.ErrnoException).code === 'ENOTDIR' && path === recordPath())
    )
      return
    throw new AccountError(`${path}: restore a readable regular file`)
  }
}
function object(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v)
}
export function readRecord(): Map<string, RecordEntry> {
  const text = readFile(recordPath())
  if (text === undefined) return new Map()
  try {
    const obj = JSON.parse(text)
    if (!object(obj)) throw Error()
    const entries = new Map<string, RecordEntry>()
    for (const [id, a] of Object.entries(obj)) {
      if (
        !idPattern.test(id) ||
        !object(a) ||
        !agents.includes(a.agent as Agent) ||
        (a.home !== undefined && typeof a.home !== 'string') ||
        (a.token !== undefined && (typeof a.token !== 'string' || !variable.test(a.token))) ||
        (a.retired !== undefined && typeof a.retired !== 'boolean')
      )
        throw Error()
      entries.set(id, a as unknown as RecordEntry)
    }
    return entries
  } catch {
    throw new AccountError(`${recordPath()}: restore the account record from backup`)
  }
}

const header = /^\s*\[\s*accounts\s*\.\s*["']?([\w-]+)["']?\s*\]\s*(?:#.*)?$/
function check(
  text: string,
  previous: Map<string, RecordEntry>
): { config: Config; bindings: Map<string, RecordEntry> } {
  const lines = text.split('\n')
  const locations = new Map<string, number>()
  let section = ''
  lines.forEach((line, i) => {
    const h = header.exec(line)
    if (h) {
      section = h[1]
      locations.set(section + '.', i + 1)
    }
    const m = /^\s*([\w-]+)\s*=/.exec(line)
    if (m) locations.set(section + '.' + m[1], i + 1)
  })
  function fail(
    field: string,
    fix: string,
    id = '',
    line = locations.get(id + '.' + field) ?? locations.get(id + '.')
  ): never {
    throw new AccountError(`${configPath()}${line ? ':' + line : ''}: ${field}: ${fix}`)
  }
  let parsed: Config
  try {
    parsed = Bun.TOML.parse(text) as unknown as Config
  } catch {
    // Bun reports the JS call site and may quote a secret in its message.
    for (let i = 1; i <= lines.length; i++) {
      try {
        Bun.TOML.parse(lines.slice(0, i).join('\n'))
      } catch {
        fail('TOML', 'fix the syntax or duplicate field', '', i)
      }
    }
    fail('TOML', 'fix the syntax')
  }
  if (parsed.version !== 1) fail('version', 'set version = 1')
  if (parsed.model_tests !== undefined && typeof parsed.model_tests !== 'boolean')
    fail('model_tests', 'use true or false')
  if (
    parsed.secrets !== undefined &&
    (typeof parsed.secrets !== 'string' || !isAbsolute(expand(parsed.secrets)) || /[\0\r\n]/.test(parsed.secrets))
  )
    fail('secrets', 'use an absolute path or ~/path')
  for (const k of Object.keys(parsed))
    if (!['version', 'model_tests', 'secrets', 'accounts'].includes(k))
      fail('config', 'remove the unknown field', '', locations.get('.' + k))
  if (parsed.accounts === undefined) parsed.accounts = {}
  if (!object(parsed.accounts)) fail('accounts', 'use [accounts.id] tables')
  const reserved = new Set(['claude-fanout', 'openrouter', 'agentrun', 'anthropic-api', 'openai-api'])
  for (const [id, a] of Object.entries(parsed.accounts)) {
    if (a?.agent === 'omp' && id !== 'omp') {
      reserved.add(id + '-anthropic-api')
      reserved.add(id + '-openai-api')
    }
  }
  const names = new Set([
    ...agents,
    ...defaults.keys(),
    ...previous.keys(),
    ...Object.keys(parsed.accounts),
    ...reserved
  ])
  const ports = new Map<number, string>()
  const defaultProxy = proxyDir()
  const proxyHomes = new Set<string>()
  const seen = new Set<Agent>()
  const bindings = new Map(previous)
  for (const [id, a] of previous) if (!Object.hasOwn(parsed.accounts, id)) bindings.set(id, { ...a, retired: true })
  for (const [id, a] of Object.entries(parsed.accounts)) {
    const old = previous.get(id)
    const base = defaults.get(id)
    if (!idPattern.test(id) || reserved.has(id))
      fail('id', 'choose an unused lowercase ID starting with a letter, up to 32 letters, digits or hyphens', id)
    if (!object(a)) fail('accounts', 'use an account table', id)
    for (const k of Object.keys(a))
      if (!['agent', 'home', 'token', 'name', 'alias', 'paid', 'reserve'].includes(k))
        fail('accounts', 'remove the unknown field', id, locations.get(id + '.' + k))
    if (!agents.includes(a.agent) || (base && base.agent !== a.agent))
      fail('agent', 'use a supported agent and its own or a new ID', id)
    for (const k of ['paid', 'reserve'] as const)
      if (a[k] !== undefined && typeof a[k] !== 'boolean') fail(k, 'use true or false', id)
    for (const k of ['name', 'home', 'alias', 'token'] as const)
      if (a[k] !== undefined && (typeof a[k] !== 'string' || !a[k].trim() || /[\x00-\x1f\x7f]/.test(a[k])))
        fail(k, 'use a nonempty single-line string', id)
    if (a.alias !== undefined) {
      if (!idPattern.test(a.alias) || names.has(a.alias)) fail('alias', 'choose an unused short ID', id)
      names.add(a.alias)
    }
    a.home ??= base?.home
    a.token ??= base?.token ?? (a.agent === 'meta' ? builtIn.accounts.meta.token : undefined)
    a.name ??= base?.name
    if (a.agent === 'claude' && !a.token) a.token = id.toUpperCase().replaceAll('-', '_') + '_OAUTH_TOKEN'
    if (a.agent === 'codex' && !a.home) fail('home', 'set a separate Codex folder', id)
    if (a.token !== undefined && !variable.test(a.token))
      fail('token', 'use an uppercase environment variable name', id)
    const proxy = ['river', 'openrouter-fanout', 'modelscope'].includes(a.agent)
    if (seen.has(a.agent)) {
      if (a.agent === 'agy') fail('agent', 'AGY shares one keyring login. Keep only one AGY account', id)
      if (!a.home && (proxy || a.agent === 'opencode' || !a.token))
        fail('home', proxy || a.agent === 'opencode' ? 'set a separate home' : 'set a separate home or token', id)
    }
    seen.add(a.agent)
    let home = accountHome(a)
    if (home) {
      try {
        const root = realpathSync(homeDir())
        // A known login that cannot be reached is only unavailable, whatever its path went through.
        if (old?.home && !existsSync(home)) home = join(homeDir(), old.home.slice(1))
        if (!isAbsolute(home) || !resolve(home).startsWith(resolve(homeDir()) + '/') || home.split('/').includes('..'))
          throw Error()
        let parent = dirname(home)
        while (parent !== homeDir() && parent !== dirname(parent)) {
          if (lstatSync(parent, { throwIfNoEntry: false }) && !realpathSync(parent).startsWith(root + '/'))
            throw Error()
          parent = dirname(parent)
        }
        // A known account whose folder is gone is only unavailable. Adoption also keeps dormant built-in ones.
        if ((old || a.home === base?.home) && !lstatSync(home, { throwIfNoEntry: false }))
          home = join(root, home.slice(homeDir().length))
        else {
          home = realpathSync(home)
          if (!statSync(home).isDirectory()) throw Error()
        }
        if (
          !home.startsWith(root + '/') ||
          /^\.(?:claude|claude-main|claude2|modelscope|fanout-[^/]+)-fanout(?:\/|$)/.test(
            home.slice(root.length + 1)
          ) ||
          ['workers', 'omp-agent', 'worktrees'].some(
            (dir) => home === join(primaryDataDir(), dir) || home!.startsWith(join(primaryDataDir(), dir) + '/')
          )
        )
          throw Error()
      } catch {
        fail('home', 'use an existing login folder inside your home, outside fanout workers', id)
      }
    }
    if (proxy || (a.agent === 'omp' && !a.token)) {
      const dir = home ?? (existsSync(defaultProxy) ? realpathSync(defaultProxy) : defaultProxy)
      const key = a.agent + ':' + dir
      if (proxyHomes.has(key)) fail('home', 'set a separate proxy folder', id)
      proxyHomes.add(key)
      // OMP reads a key from the folder but never connects to the proxy.
      let port: unknown
      try {
        if (proxy) port = (Bun.YAML.parse(readFileSync(join(dir, 'config.yaml'), 'utf8')) as { port?: unknown }).port
      } catch {
        // The adapter reports missing or invalid proxy settings.
      }
      if (typeof port === 'number' && Number.isInteger(port) && port > 0 && port <= 65535) {
        if (ports.has(port) && ports.get(port) !== dir)
          fail('home', `proxy port ${port} is shared by different folders. Set a unique port in each config.yaml`, id)
        ports.set(port, dir)
      }
    }
    // Relative to the home folder, so that moving it does not look like another login.
    if (home) home = '~' + home.slice(realpathSync(homeDir()).length)
    const binding = { agent: a.agent, home, token: a.token }
    for (const k of ['agent', 'home', 'token'] as const)
      if (old && old[k] !== binding[k]) fail(k, 'choose a new ID for a different login', id)
    for (const [other, b] of bindings) {
      if (id === other) continue
      if (home && b.home === home) fail('home', 'choose a folder used by no other account', id)
      if (a.token && a.token === b.token) fail('token', 'choose a separate variable per account', id)
    }
    bindings.set(id, binding)
  }
  return { config: parsed, bindings }
}

function encodeRecord(bindings: Map<string, RecordEntry>): string {
  return JSON.stringify(Object.fromEntries(bindings), null, 2) + '\n'
}

function clearAbandonedSecrets() {
  for (const path of new Set([join(dirname(configPath()), 'secrets.env'), secretsFile()])) {
    if (!existsSync(dirname(path))) continue
    for (const file of readdirSync(dirname(path), { withFileTypes: true })) {
      if (!file.isFile() || !file.name.startsWith(basename(path) + '.')) continue
      const pid = Number(/^([1-9]\d{0,9})\.tmp$/.exec(file.name.slice(basename(path).length + 1))?.[1])
      if (pid <= 0x7fffffff && isStale({ pid, startTicks: 0 })) unlinkSync(join(dirname(path), file.name))
    }
  }
}

export function locked<T>(work: () => T): T {
  if (usingFallbackDir()) throw new AccountError('Cannot write accounts.json. Restore the data folder.')
  mkdirSync(runDir(), { recursive: true, mode: 0o700 })
  const lock = join(runDir(), 'accounts.lock')
  const owner = JSON.stringify({ pid: process.pid, startTicks: readStartTicks(process.pid) })
  const take = () => writeFileSync(lock, owner, { flag: 'wx', mode: 0o600 })
  try {
    try {
      take()
    } catch {
      // A killed command leaves its lock behind. A power cut can also empty it.
      const age = Date.now() - statSync(lock).mtimeMs
      let data
      try {
        data = JSON.parse(readFileSync(lock, 'utf8'))
      } catch (e) {
        if (age < 5000) throw e
      }
      if (data && !isStale(typeof data === 'number' ? { pid: data, startTicks: 0 } : data)) throw Error()
      unlinkSync(lock)
      take()
    }
  } catch {
    throw new BusyError('Accounts are locked. Retry after the other change finishes.')
  }
  try {
    clearAbandonedSecrets()
    return work()
  } finally {
    unlinkSync(lock)
  }
}

// A valid file edited by hand also binds its IDs before a worker may start.
export function loadAccounts(): void {
  // Another run may be recording the same edit.
  for (let tries = 1; ; tries++)
    try {
      return readAccounts()
    } catch (e) {
      if (!(e instanceof BusyError) || tries === 20) throw e
      Bun.sleepSync(50)
    }
}

export function readAccounts(readOnly = false): void {
  // On errors only history is available, from the record and legacy bindings.
  config = { version: 1, accounts: {} }
  record = readRecord()
  const text = readFile(configPath())
  if (text === undefined) {
    if (existsSync(recordPath()))
      throw new AccountError(`${configPath()}: missing config. Restore it or run agent-ops setup.`)
    config = builtIn
    return
  }
  const checked = check(text, record)
  if (!readOnly && (!existsSync(recordPath()) || encodeRecord(record) !== encodeRecord(checked.bindings))) {
    locked(() => {
      if (text !== readFile(configPath()) || encodeRecord(record) !== encodeRecord(readRecord()))
        throw new BusyError('Accounts changed. Retry.')
      writeDurable(recordPath(), encodeRecord(checked.bindings))
    })
  }
  config = checked.config
  record = checked.bindings
}

function table(id: string, a: Settings): string {
  const fields = Object.entries(a)
    .filter(([, v]) => v !== undefined)
    .map(([k, v]) => `${k} = ${JSON.stringify(v)}`)
  return `\n[accounts.${id}]\n${fields.join('\n')}\n`
}
function adoptText(): string {
  return (
    `version = 1\nsecrets = ${JSON.stringify(builtIn.secrets)}\nmodel_tests = true\n` +
    [...defaults]
      .map(([id, a]) => table(id, a.agent === 'codex' && codexLogin(a) === 'apikey' ? { ...a, paid: true } : a))
      .join('')
  )
}
const usage = `usage: ${commandName} account list | adopt | remove <id> | add <agent> [--id ID] [--home DIR] [--name NAME] [--token VAR] [--alias ID] [--reserve] [--paid]`

function edited(text: string, cmd: string, args: string[], current: Config): string {
  const [first, ...flags] = args
  const fields = new Map<string, string | boolean>()
  while (flags.length) {
    const flag = flags.shift()!
    if (!flag.startsWith('--')) throw new AccountError(usage)
    const k = flag.slice(2)
    if (k === 'paid' || k === 'reserve') fields.set(k, true)
    else if (['id', 'home', 'token', 'name', 'alias'].includes(k) && flags.length) fields.set(k, flags.shift()!)
    else throw new AccountError(usage)
  }
  const id = String(fields.get('id') ?? first)
  fields.delete('id')
  if (!first || !idPattern.test(id)) throw new AccountError(usage)
  const existing = Object.hasOwn(current.accounts, id) && current.accounts[id]
  if (cmd === 'add' && !existing) {
    if (!agents.includes(first as Agent)) throw new AccountError(usage)
    return text + table(id, { agent: first as Agent, ...Object.fromEntries(fields) })
  }
  if (!existing) throw new AccountError('Unknown account. Run agent-ops account list.')
  const lines = text.split('\n')
  const start = lines.findIndex((l) => header.exec(l)?.[1] === id)
  if (start < 0) throw new AccountError(`${configPath()}: accounts: use [accounts.id] tables before editing`)
  let end = start + 1
  while (end < lines.length && !/^\s*\[/.test(lines[end])) end++
  if (cmd === 'remove' && args.length === 1) {
    lines.splice(start, end - start)
  } else if (cmd === 'add' && first === existing.agent && fields.size === 1 && fields.has('paid')) {
    const at = lines.findIndex((l, i) => i > start && i < end && /^\s*paid\s*=/.test(l))
    if (at < 0) lines.splice(start + 1, 0, 'paid = true')
    else lines[at] = lines[at].replace('false', 'true')
  } else throw new AccountError('Use a new ID or enable spending with --paid.')
  return lines.join('\n')
}

// Setup previews edits without binding IDs or touching the data folder.
export function accountFiles(changes: string[][], fresh = false) {
  const before = readFile(configPath())
  const previous = readRecord()
  if (!fresh && before === undefined && previous.size)
    throw new AccountError(`${configPath()}: restore the missing config or run agent-ops setup`)
  let text = before ?? (fresh || existsSync(recordPath()) ? 'version = 1\n' : adoptText())
  let current = check(text, previous)
  const adopted = before === undefined && !previous.size && current.config.model_tests
  for (const [cmd, ...args] of changes) {
    if (cmd === 'adopt') {
      if (before !== undefined || existsSync(recordPath()))
        throw new AccountError(
          'Cannot adopt over an existing config or record. Restore the config or use agent-ops account add.'
        )
      continue
    }
    text = edited(text, cmd, args, current.config)
    current = check(text, current.bindings)
  }
  return { text, bindings: encodeRecord(current.bindings), count: Object.keys(current.config.accounts).length, adopted }
}

export function checkJobs() {
  if (readdirSync(runDir()).some((f) => f.endsWith('.lease')))
    throw new AccountError('A job is running. Wait for it to finish.')
}

export async function accountCommand([cmd, ...args]: string[]): Promise<number> {
  if (cmd === 'list' && !args.length) {
    loadAccounts()
    for (const a of accounts()) {
      const problem = a.agent === 'codex' && codexLogin(a) === 'damaged' ? damagedAuth : ''
      console.log(
        [a.id, a.agent, a.name ?? a.id, a.home, a.alias, a.reserve ? 'reserve' : '', a.paid ? 'paid' : '', problem]
          .filter(Boolean)
          .join('\t')
      )
    }
    return 0
  }
  if (!['add', 'remove', 'adopt'].includes(cmd) || (cmd === 'adopt' && args.length)) throw new AccountError(usage)
  const { reapStaleLeases } = await import('./reaper')
  // Reap against current bindings and preserve any login being removed after a hand edit.
  if (existsSync(configPath())) loadAccounts()
  await reapStaleLeases()
  return locked(() => {
    checkJobs()
    if (existsSync(pendingPath())) throw new AccountError('A setup is not finished. Run agent-ops setup first.')
    const next = accountFiles([[cmd, ...args]])
    mkdirSync(dirname(configPath()), { recursive: true, mode: 0o700 })
    writeDurable(configPath(), next.text)
    writeDurable(recordPath(), next.bindings)
    console.log(`Wrote accounts.json and config.toml (${next.count} accounts)`)
    if (next.adopted) console.log('Adopted built-in logins, paid permissions, secrets path and daily model tests.')
    return 0
  })
}
