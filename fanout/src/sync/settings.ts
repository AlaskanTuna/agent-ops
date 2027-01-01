import { lstatSync, readFileSync, realpathSync, renameSync, rmSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { homeDir } from '../paths'
import { writeDurable } from '../durable'
import { sha256 } from './hash'
import { checkParent, ensureDir, flush, markPersonal, readState, stateDir, writeState } from './state'
import { portableHome } from './render'
import { SyncError } from './types'

export const settingsId = '.config/agent-ops/settings.shared.json'
const codexFile = '.codex/config.toml'
const ompFile = '.omp/agent/config.yml'
const roles = ['default', 'smol', 'slow'] as const
type Roles = Partial<Record<(typeof roles)[number], string>>
interface Codex {
  model_verbosity?: string
  developer_instructions?: string
  mcp_servers?: Record<string, { enabled?: boolean }>
  skills?: { config?: { path: string; enabled?: boolean }[] }
}
interface Omp {
  modelRoles?: Roles
  enabledModels?: string[]
}
interface Settings {
  codex?: Pick<Codex, 'model_verbosity' | 'developer_instructions'> & {
    disable_mcp?: string[]
    disable_skills?: string[]
  }
  omp?: Roles & Pick<Omp, 'enabledModels'>
}

function valid(ok: unknown): asserts ok {
  if (!ok) throw new SyncError('Unsafe or unsupported settings')
}

function localFile(home: string, id: string) {
  const path = join(home, id)
  const info = lstatSync(path, { throwIfNoEntry: false })
  if (!info) return
  valid(
    info.isFile() &&
      info.nlink === 1 &&
      info.size <= 20 * 1024 ** 2 &&
      realpathSync(path) === join(realpathSync(home), id)
  )
  return { path, info, text: new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(readFileSync(path)) }
}

const levels = ['low', 'medium', 'high']
const server = /^[\w.-]+$/
const roleModel = /^[\w-]+\/[\w-][\w.-]*(?::[a-z]+)?$/
const model = /^[\w-]+\/[\w-][\w.-]*$/
const skill = /^(?:\.(?:codex|claude)\/skills\/)?[\w-]+(?:\/[\w-]+)*$/
const strings = (v: unknown, pattern: RegExp) =>
  Array.isArray(v) && v.every((s) => typeof s === 'string' && pattern.test(s))

function validate(settings: Settings) {
  const { codex, omp } = settings
  if (codex) {
    if (codex.model_verbosity !== undefined) valid(levels.includes(codex.model_verbosity))
    if (codex.developer_instructions !== undefined) valid(typeof codex.developer_instructions === 'string')
    if (codex.disable_mcp !== undefined) valid(strings(codex.disable_mcp, server))
    if (codex.disable_skills !== undefined) valid(strings(codex.disable_skills, skill))
  }
  if (omp) {
    if (omp.enabledModels !== undefined) valid(strings(omp.enabledModels, model))
    for (const role of roles) {
      const value = omp[role]
      if (value !== undefined) valid(typeof value === 'string' && roleModel.test(value))
    }
  }
  return settings
}

function yaml(text: string): Omp {
  return (Bun.YAML.parse(text) ?? {}) as Omp
}

// One name that cannot travel stays behind alone. The other settings still go.
export function sourceSettings(home: string): { modified: number; data?: Buffer; skipped: string[] } {
  const settings: Settings = {}
  const skipped: string[] = []
  function keep(ok: boolean, name: string) {
    if (!ok) skipped.push(name)
    return ok
  }
  const toml = localFile(home, codexFile)
  const config = localFile(home, ompFile)
  if (toml) {
    const parsed = Bun.TOML.parse(toml.text) as Codex
    const codex: NonNullable<Settings['codex']> = {}
    if (parsed.model_verbosity !== undefined && keep(levels.includes(parsed.model_verbosity), 'Codex: model_verbosity'))
      codex.model_verbosity = parsed.model_verbosity
    if (parsed.developer_instructions !== undefined) {
      valid(typeof parsed.developer_instructions === 'string')
      codex.developer_instructions = portableHome(Buffer.from(parsed.developer_instructions), home).toString()
    }
    for (const [name, entry] of Object.entries(parsed.mcp_servers ?? {}))
      if (entry.enabled === false && keep(server.test(name), 'Codex: MCP ' + name))
        (codex.disable_mcp ??= []).push(name)
    for (const entry of parsed.skills?.config ?? []) {
      if (entry.enabled !== false || !entry.path?.startsWith(home + '/')) continue
      const path = entry.path.slice(home.length + 1)
      if (!/^\.(agents|codex|claude)\/skills\/.*\/SKILL\.md$/.test(path)) continue
      const name = path.replace(/^\.agents\/skills\//, '').slice(0, -'/SKILL.md'.length)
      if (keep(skill.test(name), 'Codex: skill ' + name)) (codex.disable_skills ??= []).push(name)
    }
    if (Object.keys(codex).length) settings.codex = codex
  }
  if (config) {
    const { modelRoles, enabledModels } = yaml(config.text)
    const omp: Settings['omp'] = {}
    for (const key of roles) {
      const value = modelRoles?.[key]
      if (value !== undefined && keep(roleModel.test(value), 'OMP: ' + key)) omp[key] = value
    }
    if (enabledModels !== undefined) {
      valid(Array.isArray(enabledModels))
      const shared = enabledModels.filter((name) => keep(model.test(name), 'OMP: ' + name))
      if (shared.length || !enabledModels.length) omp.enabledModels = shared
    }
    if (Object.keys(omp).length) settings.omp = omp
  }
  const modified = Math.max(toml?.info.ctimeMs ?? 0, config?.info.ctimeMs ?? 0)
  if (!settings.codex && !settings.omp) return { modified, skipped }
  return {
    modified,
    skipped,
    data: Buffer.from(JSON.stringify(validate(settings), null, 2) + '\n')
  }
}

type Change = (key: string, current: unknown, value: unknown) => boolean

function editCodex(
  home: string,
  text: string,
  settings: NonNullable<Settings['codex']>,
  change: Change,
  skipped: string[]
) {
  const expected = Bun.TOML.parse(text) as Codex
  const nl = text.includes('\r\n') ? '\r\n' : '\n'
  const lines = text ? text.split(/(?<=\n)/) : []
  // Instruction text may itself contain lines that look like TOML headers.
  for (let i = 0; i < lines.length; i++) {
    const opening = /^\s*[\w-]+\s*=\s*("""|''')/.exec(lines[i])
    if (!opening || lines[i].slice(opening[0].length).includes(opening[1])) continue
    let end = i + 1
    while (end < lines.length && !lines[end].includes(opening[1])) end++
    valid(end < lines.length)
    lines.splice(i, end - i + 1, lines.slice(i, end + 1).join(''))
  }
  function set(key: string, value: string | boolean, section = '', index = 0) {
    let start = 0
    if (section) {
      const headers = lines.flatMap((line, i) =>
        line.split('#')[0].trim().replaceAll(/["']/g, '') === section ? [i] : []
      )
      valid(headers[index] !== undefined)
      start = headers[index] + 1
    }
    for (let i = start; i < lines.length && !/^\s*\[/.test(lines[i]); i++) {
      const match = /^\s*([\w-]+)\s*=\s*/.exec(lines[i])
      if (!match || match[1] !== key) continue
      const old = lines[i].slice(match[0].length)
      const literal =
        /^(?:"""[\s\S]*?"""|'''[\s\S]*?'''|"(?:\\.|[^"\\])*"|'[^']*'|true|false)(?=[ \t]*(?:#|\r?\n|$))/.exec(old)
      valid(literal)
      const replacement =
        old.startsWith("'") && typeof value === 'string' && !/['\r\n]/.test(value)
          ? "'" + value + "'"
          : JSON.stringify(value)
      lines[i] = match[0] + replacement + old.slice(literal[0].length)
      return
    }
    if (start && !lines[start - 1].endsWith('\n')) lines[start - 1] += nl
    lines.splice(start, 0, key + ' = ' + JSON.stringify(value) + nl)
  }
  for (const key of ['model_verbosity', 'developer_instructions'] as const) {
    const value = settings[key]?.replaceAll('@HOME@', () => home)
    if (value !== undefined && change(key, expected[key], value)) {
      expected[key] = value
      set(key, value)
    }
  }
  const servers = expected.mcp_servers ?? {}
  const browser = servers.browsermcp
  for (const name of settings.disable_mcp ?? []) {
    const server = Object.hasOwn(servers, name) && servers[name]
    if (!server) continue
    if (
      ['playwright', 'chrome-devtools'].includes(name) &&
      (!browser || browser.enabled === false || settings.disable_mcp?.includes('browsermcp'))
    ) {
      skipped.push('Codex: browsermcp unavailable, kept browser tools')
      continue
    }
    if (change('MCP ' + name, server.enabled, false)) {
      server.enabled = false
      set('enabled', false, '[mcp_servers.' + name + ']')
    }
  }
  for (const name of new Set(settings.disable_skills)) {
    const path = join(home, name.startsWith('.') ? '' : '.agents/skills', name, 'SKILL.md')
    const info = statSync(path, { throwIfNoEntry: false })
    if (!info?.isFile() || info.nlink !== 1 || !realpathSync(path).startsWith(realpathSync(home) + '/')) continue
    expected.skills ??= {}
    const entries = (expected.skills.config ??= [])
    const matches = entries.flatMap((e, i) => (e.path === path ? [i] : []))
    const current = matches.some((i) => entries[i].enabled === true)
      ? true
      : matches.length && matches.every((i) => entries[i].enabled === false)
        ? false
        : undefined
    if (!change('skill ' + name, current, false)) continue
    if (!matches.length) {
      entries.push({ path, enabled: false })
      lines.push(nl + '[[skills.config]]' + nl + 'path = ' + JSON.stringify(path) + nl + 'enabled = false' + nl)
    } else
      for (const i of matches) {
        entries[i].enabled = false
        set('enabled', false, '[[skills.config]]', i)
      }
  }
  const result = lines.join('')
  valid(isDeepStrictEqual(Bun.TOML.parse(result), expected))
  return result
}

function parseSettings(data: Buffer): Settings {
  const settings = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(data))
  function keys(value: unknown, names: string[]) {
    valid(
      value &&
        typeof value === 'object' &&
        !Array.isArray(value) &&
        Object.keys(value).every((key) => names.includes(key))
    )
  }
  keys(settings, ['codex', 'omp'])
  if ('codex' in settings)
    keys(settings.codex, ['model_verbosity', 'developer_instructions', 'disable_mcp', 'disable_skills'])
  if ('omp' in settings) keys(settings.omp, [...roles, 'enabledModels'])
  return validate(settings)
}

const temporary = (path: string, name: string) => join(dirname(path), '.agent-ops-settings-' + name)

export function applySettings(
  data: Buffer | undefined,
  take: boolean,
  transaction?: string,
  beforeReplace?: (id: string, before: string, after: string) => void
) {
  let settings
  try {
    settings = data && parseSettings(data)
  } catch {
    return { held: ['Invalid shared settings'], differences: [], skipped: [], changed: false }
  }
  const previous = readState('settings-state') ?? {}
  const next: Record<string, string> = {}
  // A missing provider or tool pauses a setting. Only the source can drop it.
  const { codex, omp } = settings ?? {}
  const shared = [
    ...Object.keys(omp ?? {}).map((key) => 'OMP: ' + key),
    ...Object.keys(codex ?? {}).map((key) => 'Codex: ' + key),
    ...(codex?.disable_mcp ?? []).map((name) => 'Codex: MCP ' + name),
    ...(codex?.disable_skills ?? []).map((name) => 'Codex: skill ' + name)
  ]
  for (const key of shared) if (previous[key]) next[key] = previous[key]
  const held: string[] = [],
    differences: string[] = [],
    skipped: string[] = []
  let changed = false
  const home = homeDir()
  function edit(id: string, tool: string, render: (text: string, change: Change) => string) {
    for (let attempt = 0; attempt < 2; attempt++) {
      const updates: Record<string, string> = {}
      const conflicts: string[] = [],
        names: string[] = []
      const change: Change = (key, current, value) => {
        const name = tool + ': ' + key
        const digest = sha256(JSON.stringify(value))
        const equal = isDeepStrictEqual(current, value)
        if (!equal) names.push(name)
        if (!equal && !take && current !== undefined && previous[name] !== sha256(JSON.stringify(current))) {
          conflicts.push(name)
          return false
        }
        updates[name] = digest
        return !equal
      }
      let file, result
      try {
        file = localFile(home, id)
        if (!file) return
        result = render(file.text, change)
      } catch {
        held.push(tool + ': unsafe or unsupported configuration')
        break
      }
      const { path, text, info } = file
      if (result !== text && transaction) {
        const backup = join(stateDir(), 'backups', transaction, id)
        checkParent(backup)
        ensureDir(dirname(backup))
        const personal = text !== '' && previous[id] !== sha256(text)
        if (personal) markPersonal(transaction, [id])
        const temp = temporary(path, transaction)
        // A read-only or mounted config holds its own settings back. Nothing else waits for it.
        const wrote = (work: () => void) => {
          try {
            work()
            return true
          } catch {
            held.push(tool + ': cannot write configuration')
            return false
          }
        }
        try {
          if (!wrote(() => writeDurable(temp, result, info.mode & 0o777))) break
          if (localFile(home, id)?.text !== text) continue
          writeDurable(backup, text)
          flush(dirname(backup))
          if (localFile(home, id)?.text !== text) continue
          beforeReplace?.(id, sha256(text), sha256(result))
          if (!wrote(() => renameSync(temp, path))) break
          flush(dirname(path))
        } finally {
          rmSync(temp, { force: true })
        }
        if (!personal) updates[id] = sha256(result)
        changed = true
      } else if (previous[id]) updates[id] = previous[id]
      Object.assign(next, updates)
      held.push(...conflicts)
      differences.push(...names)
      return
    }
    if (!held.some((name) => name.startsWith(tool + ':'))) held.push(tool + ': configuration changed during sync')
    if (previous[id]) next[id] = previous[id]
  }
  if (codex) edit(codexFile, 'Codex', (text, change) => editCodex(home, text, codex, change, skipped))
  if (omp) edit(ompFile, 'OMP', (text, change) => editOmp(home, text, omp, change, skipped))
  if (transaction && !beforeReplace && !isDeepStrictEqual(previous, next)) writeState('settings-state', next)
  return { held, differences, changed, skipped }
}

function editOmp(
  home: string,
  text: string,
  settings: NonNullable<Settings['omp']>,
  change: Change,
  skipped: string[]
) {
  const models = localFile(home, '.omp/agent/models.yml')
  const providers =
    models && (Bun.YAML.parse(models.text) as { providers?: Record<string, { apiKey?: unknown }> })?.providers
  function available(name: string) {
    const key = providers?.[name.split('/')[0]]?.apiKey
    if (typeof key === 'string' && key.trim()) return true
    skipped.push('OMP: skipped models for unconfigured providers')
    return false
  }
  const allowed = [...new Set(settings.enabledModels?.filter(available))]
  const expected = yaml(text)
  const nl = text.includes('\r\n') ? '\r\n' : '\n'
  const lines = text ? text.split(/(?<=\n)/) : []
  function append(at: number, extra: string[]) {
    if (!extra.length) return
    if (at && !lines[at - 1].endsWith('\n')) lines[at - 1] += nl
    lines.splice(at, 0, ...extra.map((line) => line + nl))
  }
  for (const key of ['modelRoles', 'enabledModels'] as const) {
    let start = -1,
      end = lines.length
    for (const [i, line] of lines.entries()) {
      if (!line.trim() || /^[ #]/.test(line)) continue
      valid(/^[\w.-]+:(?:\s|$)/.test(line))
      if (start >= 0) end = Math.min(end, i)
      if (!line.startsWith(key + ':')) continue
      valid(start === -1 && line.split('#')[0].trim() === key + ':')
      start = i + 1
    }
    const extra: string[] = []
    const indices: number[] = []
    const byRole = new Map<string, number>()
    for (let i = start; i >= 0 && i < end; i++) {
      if (!lines[i].trim() || lines[i].trimStart().startsWith('#')) continue
      const match = /^  (?:([\w-]+):|-)[ \t]+(['"]?)[\w./:-]+\2[ \t]*(?:#.*)?(?:\r?\n)?$/.exec(lines[i])
      valid(match && !!match[1] === (key === 'modelRoles'))
      if (match[1]) {
        valid(!byRole.has(match[1]))
        byRole.set(match[1], i)
      }
      indices.push(i)
    }
    function replace(i: number, value: string) {
      lines[i] = lines[i].replace(/^(  (?:[\w-]+:|-)[ \t]+['"]?)[\w./:-]+/, '$1' + value)
    }
    if (key === 'modelRoles') {
      for (const role of roles) {
        const value = settings[role]
        if (!value || !available(value) || (settings.enabledModels && !allowed.includes(value.split(':')[0]))) continue
        if (!change(role, expected.modelRoles?.[role], value)) continue
        const index = byRole.get(role)
        if (index === undefined) extra.push('  ' + role + ': ' + value)
        else replace(index, value)
        expected.modelRoles ??= {}
        expected.modelRoles[role] = value
      }
    } else if (allowed.length) {
      // Models that cannot be shared are this machine's own. They stay, after the shared ones.
      const own = expected.enabledModels?.filter((name) => !model.test(name)) ?? []
      const current = expected.enabledModels?.filter((name) => model.test(name))
      if (!change(key, current, allowed)) continue
      const list = [...allowed, ...own]
      expected.enabledModels = list
      for (const [n, i] of indices.entries()) {
        if (list[n]) replace(i, list[n])
        else lines[i] = lines[i].includes('#') ? '  ' + lines[i].slice(lines[i].indexOf('#')) : ''
      }
      for (const name of list.slice(indices.length)) extra.push('  - ' + name)
    }
    if (extra.length && start === -1) extra.unshift(key + ':')
    append(end, extra)
  }
  const result = lines.join('')
  valid(isDeepStrictEqual(yaml(result), expected))
  return result
}

export function removeTemporary(name: string) {
  for (const id of [codexFile, ompFile]) rmSync(temporary(join(homeDir(), id), name), { force: true })
}

// False when another program wrote the file after the undo did.
export function rollbackConfig(id: string, backup: string, before: string, after: string) {
  valid(id === codexFile || id === ompFile)
  const file = localFile(homeDir(), id)
  if (!file || sha256(file.text) === before) return true
  if (sha256(file.text) !== after) return false
  const original = readFileSync(join(backup, id), 'utf8')
  valid(sha256(original) === before)
  writeDurable(file.path, original, file.info.mode & 0o777)
  flush(dirname(file.path))
  return true
}
