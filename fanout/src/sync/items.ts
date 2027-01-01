import { createHash } from 'node:crypto'
import { lstatSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'
import { settingsId, sourceSettings } from './settings'
import { loginFile } from './checks'
import { unrender } from './render'
import { sharedRows } from '../catalog'
import { parseCsv } from '../csv'
import { homeDir, privateCatalogPath } from '../paths'
import { SyncError, type Item, type Manifest, type ReadFiles, type SharedFile } from './types'

export const catalogId = '.config/agent-ops/catalog.shared.csv'
const instructions = ['.codex/AGENTS.md', '.agents/AGENTS.md', '.config/opencode/AGENTS.md', '.gemini/GEMINI.md']
const skillRoots = ['.agents/skills', '.claude/skills', '.codex/skills']
const docs = ['.agents/docs', '.claude/commands']
const ignored = (name: string) =>
  ['.git', 'node_modules', '__pycache__', '.venv', '.DS_Store'].includes(name) || name.endsWith('.pyc')

function requireValid(ok: unknown): asserts ok {
  if (!ok) throw new SyncError('Invalid setup manifest or item path. Check agent-ops sync on the source.')
}

function safe(name: string) {
  return (
    typeof name === 'string' &&
    !/[\\\p{Cc}]/u.test(name) &&
    !/^[a-z]:/i.test(name) &&
    name.split('/').every((part) => part && part !== '.' && part !== '..' && part.toLowerCase() !== '.git')
  )
}

function knownKind(id: string) {
  requireValid(safe(id))
  const parts = id.split('/')
  const name = parts.at(-1)!
  if (parts.length === 3 && skillRoots.includes(parts.slice(0, 2).join('/'))) {
    requireValid(!name.startsWith('.') && name !== 'fanout')
    return 'skill'
  }
  if (
    instructions.includes(id) ||
    id === catalogId ||
    id === settingsId ||
    ((/^\.claude\/(?:agents\/)?[^/]+\.md$/.test(id) ||
      docs.some((root) => id.startsWith(root + '/') && name.endsWith('.md'))) &&
      !parts.slice(1).some((p) => p.startsWith('.')))
  )
    return 'file'
}

export function itemKind(id: string) {
  const kind = knownKind(id)
  requireValid(kind)
  return kind
}

function record(value: unknown, keys?: string[]): asserts value is Record<string, unknown> {
  requireValid(value && typeof value === 'object' && [Object.prototype, null].includes(Object.getPrototypeOf(value)))
  if (keys) requireValid(Object.keys(value).length === keys.length && keys.every((k) => Object.hasOwn(value, k)))
}

function distinct(names: string[], omit?: (name: string, conflict: string) => void) {
  const seen = new Map<string, string>()
  for (const name of names) {
    let prefix = ''
    for (const part of name.split('/')) {
      prefix += part
      const key = prefix.normalize().toLowerCase()
      const path = prefix === name ? prefix : prefix + '/'
      const conflict = seen.get(key)
      if (conflict && conflict !== path) {
        requireValid(omit)
        omit(name, conflict)
        break
      }
      seen.set(key, path)
      prefix += '/'
    }
  }
}

export function checkManifest(value: unknown, omitUnknown?: string[]): Manifest {
  record(value, ['schema', 'setup', 'key', 'revision', 'items'])
  const { schema, setup, key, revision, items } = value
  requireValid(schema === 1 && typeof setup === 'string' && /^[\w-]{1,128}$/.test(setup))
  for (const n of [key, revision]) requireValid(typeof n === 'number' && Number.isSafeInteger(n) && n > 0)
  record(items)
  distinct(Object.keys(items))
  let count = 0
  for (const [id, item] of Object.entries(items)) {
    const known = knownKind(id)
    record(item)
    if (!known) {
      requireValid(omitUnknown)
      omitUnknown.push(id)
    }
    const kind = known ?? item.kind
    if (item.kind === 'link') {
      record(item, ['kind', 'to'])
      requireValid(
        (!known || kind === 'skill' || instructions.includes(id)) &&
          typeof item.to === 'string' &&
          safe(item.to) &&
          (!known || itemKind(item.to) === kind) &&
          Object.hasOwn(items, item.to)
      )
      count++
    } else {
      record(item, ['kind', 'files'])
      requireValid((kind === 'file' || kind === 'skill') && item.kind === kind)
      record(item.files, kind === 'file' ? [''] : undefined)
      if (kind === 'skill') requireValid(Object.hasOwn(item.files, 'SKILL.md'))
      distinct(Object.keys(item.files))
      for (const [name, file] of Object.entries(item.files)) {
        if (kind === 'skill') requireValid(safe(name) && !name.split('/').some(ignored))
        record(file, ['mode', 'sha256'])
        requireValid(
          (file.mode === 0o644 || file.mode === 0o755) &&
            typeof file.sha256 === 'string' &&
            /^[a-f0-9]{64}$/.test(file.sha256)
        )
        count++
      }
    }
    requireValid(count <= 10000)
  }
  const manifest = value as unknown as Manifest
  const done = new Set<string>()
  for (const id of Object.keys(items)) {
    let target = id
    const chain = new Set<string>()
    while (!done.has(target)) {
      requireValid(!chain.has(target))
      chain.add(target)
      const item = manifest.items[target]
      if (item.kind !== 'link') break
      target = item.to
    }
    for (const name of chain) done.add(name)
  }
  for (const id of omitUnknown ?? []) delete manifest.items[id]
  return manifest
}

export function manifestHash(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex')
}

export function itemHash(item: Item): string {
  const text =
    item.kind === 'link'
      ? 'link ' + item.to
      : Object.entries(item.files)
          .map(([name, file]) => file.mode.toString(8) + ' ' + file.sha256 + ' ' + name)
          .sort()
          .join('\n')
  return manifestHash(Buffer.from(text))
}

export const manifestLimit = 5 * 1024 ** 2
export const fileLimit = 20 * 1024 ** 2
export const totalLimit = 400 * 1024 ** 2

const shared = [
  'harness',
  'model',
  'efforts',
  'tier',
  'price_in',
  'price_cached',
  'price_out',
  'price_call',
  'data_class',
  'status',
  'note'
]

type Row = Record<string, string>
function csv(fields: string[], rows: Row[]) {
  const escape = (value: string) => (/[,"\r\n]|^\s|\s$/.test(value) ? '"' + value.replaceAll('"', '""') + '"' : value)
  return Buffer.from(
    [fields.map(escape).join(','), ...rows.map((row) => fields.map((k) => escape(row[k] ?? '')).join(','))].join('\n') +
      '\n'
  )
}

export const privateOnly = 'no shared model settings'

function projectCatalog(text: string) {
  let rows: Row[]
  try {
    rows = sharedRows(text).filter((row) => shared.slice(2).some((k) => row[k]))
  } catch {
    throw new SyncError('invalid shared model settings')
  }
  if (!rows.length) throw new SyncError(privateOnly)
  return csv(shared, rows)
}

export function restoreCatalog(current: string, previous: string) {
  const key = (row: Row) => JSON.stringify([row.harness, row.model])
  const local = parseCsv(current)
  if (!previous) {
    const fields = Object.keys(local[0])
    for (const row of local) {
      for (const field of shared.slice(2)) if (field !== 'data_class' || row[field] === 'public-only') row[field] = ''
    }
    return csv(fields, local)
  }
  const byModel = new Map(local.map((row) => [key(row), row]))
  const fields = [...new Set([...Object.keys(local[0] ?? {}), ...shared])]
  const rows = parseCsv(previous).map((row) => {
    const privateRow = byModel.get(key(row))
    byModel.delete(key(row))
    return { ...privateRow, ...row }
  })
  for (const row of byModel.values()) {
    for (const field of shared.slice(2)) row[field] = ''
    if (fields.some((k) => !shared.includes(k) && row[k])) rows.push(row)
  }
  return csv(fields, rows)
}

export function scan(home = homeDir(), sourceCatalog: boolean | string = true, published: string[] = []) {
  const items: Manifest['items'] = {}
  const logins: Record<string, string> = {}
  const omitted: Record<string, string> = {}
  const modified: Record<string, number> = {}
  const readers = new Map<string, () => Buffer>()
  let root: string
  try {
    root = realpathSync(home)
  } catch {
    throw new SyncError('Cannot read the home folder. Check HOME and run agent-ops sync now.')
  }
  const privatePath = home === homeDir() ? privateCatalogPath() : join(home, '.config/agent-ops/catalog.csv')
  const catalog =
    typeof sourceCatalog === 'string' ? sourceCatalog : sourceCatalog ? privatePath : join(home, catalogId)
  function notes() {
    const path = join(home, '.config/agent-ops/local.md')
    const info = lstatSync(path, { throwIfNoEntry: false })
    if (!info) return Buffer.alloc(0)
    if (!info.isFile() || info.size > fileLimit)
      throw new SyncError('Cannot read local.md. Check the file and run agent-ops sync now.')
    return readFileSync(inside(path))
  }
  let total = 0,
    count = 0
  const requireSource = (ok: unknown, reason: string) => {
    if (!ok) throw new SyncError(reason)
  }
  function inside(path: string, base = root) {
    const real = realpathSync(path)
    requireSource(real === base || real.startsWith(base + '/'), 'link leaves the folder')
    return real
  }
  function collect(id: string, path: string) {
    const kind = itemKind(id)
    const info = lstatSync(path, { throwIfNoEntry: false })
    if (!info) return
    modified[id] = info.ctimeMs
    if (info.isSymbolicLink()) {
      requireSource(kind === 'skill' || instructions.includes(id), 'unsupported link')
      const to = relative(root, inside(path))
      let target
      try {
        target = itemKind(to)
      } catch {}
      requireSource(to !== id && target === kind, 'lives in ~/' + to)
      items[id] = { kind: 'link', to }
      return
    }
    const base = kind === 'skill' ? inside(path) : root
    function add(file: string, name: string): SharedFile {
      const actual = inside(file, base)
      if (kind === 'skill' && (loginFile(file) || loginFile(actual))) {
        logins[id] = join(id, name)
        throw new SyncError('login file')
      }
      const stat = statSync(actual)
      requireSource(stat.isFile(), 'not a regular file')
      requireSource(stat.size <= fileLimit, 'file too large')
      modified[id] = Math.max(modified[id], stat.ctimeMs, lstatSync(file).ctimeMs)
      function load() {
        requireSource(inside(file, base) === actual && statSync(actual).size <= fileLimit, 'file changed')
        const bytes = readFileSync(actual)
        if (kind === 'skill' || !sourceCatalog) return bytes
        const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)
        if (id === catalogId) return projectCatalog(text)
        const local = id === '.agents/AGENTS.md' || id === '.claude/CLAUDE.md' ? notes() : Buffer.alloc(0)
        return unrender(id, bytes, home, local)
      }
      const data = load()
      total += data.length
      count++
      requireSource(data.length <= fileLimit, 'file too large')
      requireSource(total <= totalLimit && count <= 10000, 'setup too large')
      const sha256 = manifestHash(data)
      readers.set(join(id, name), () => {
        const next = load()
        requireSource(manifestHash(next) === sha256, 'file changed')
        return next
      })
      return { mode: stat.mode & 0o111 ? 0o755 : 0o644, sha256 }
    }
    if (kind === 'file') {
      items[id] = { kind, files: { '': add(path, '') } }
      return
    }
    requireSource(
      info.isDirectory() && lstatSync(join(path, 'SKILL.md'), { throwIfNoEntry: false }),
      'missing SKILL.md'
    )
    const files: Record<string, SharedFile> = Object.create(null)
    function walk(folder: string) {
      for (const entry of readdirSync(folder, { withFileTypes: true })) {
        if (ignored(entry.name)) continue
        const file = join(folder, entry.name)
        const name = relative(path, file)
        requireSource(safe(name), 'unsafe file name')
        if (entry.isDirectory()) {
          modified[id] = Math.max(modified[id], lstatSync(file).ctimeMs)
          walk(file)
        } else files[name] = add(file, name)
      }
    }
    walk(path)
    requireSource(files['SKILL.md'], 'missing SKILL.md')
    distinct(Object.keys(files))
    items[id] = { kind, files }
  }

  function attempt(id: string, fn: () => void) {
    const bytes = total,
      n = count
    try {
      fn()
    } catch (error) {
      total = bytes
      count = n
      omitted[id] = error instanceof SyncError ? error.message : 'unreadable source'
    }
  }
  function visit(id: string, path = join(home, id)) {
    attempt(id, () => {
      if (!lstatSync(dirname(path), { throwIfNoEntry: false })) return
      inside(dirname(path))
      collect(id, path)
    })
  }
  function list(id: string, recursive = false) {
    const folder = join(home, id)
    attempt(id, () => {
      if (!lstatSync(folder, { throwIfNoEntry: false })) return
      inside(folder)
      for (const entry of readdirSync(folder, { withFileTypes: true })) {
        const child = id + '/' + entry.name
        if (skillRoots.includes(id)) {
          if (entry.name.startsWith('.') || entry.name === 'fanout') omitted[child] = 'excluded skill'
          else visit(child)
          continue
        }
        if (entry.name.startsWith('.') || /\.bak(?![a-z])/i.test(entry.name)) {
          if (entry.name.endsWith('.md')) omitted[child] = 'hidden or backup file'
          continue
        }
        if (entry.name.endsWith('.md')) visit(child)
        else if (recursive && entry.isDirectory()) list(child, true)
        else if (recursive && entry.isSymbolicLink()) omitted[child] = 'unsupported link'
      }
    })
  }
  for (const id of instructions) visit(id)
  for (const folder of ['.claude', '.claude/agents', ...skillRoots]) list(folder)
  for (const folder of docs) list(folder, true)
  visit(catalogId, catalog)
  if (sourceCatalog)
    attempt(settingsId, () => {
      const source = sourceSettings(home)
      const { data } = source
      for (const name of source.skipped) omitted[name] = 'unsupported value or name'
      if (!data) return
      modified[settingsId] = source.modified
      total += data.length
      count++
      requireSource(data.length <= fileLimit && total <= totalLimit && count <= 10000, 'settings too large')
      items[settingsId] = { kind: 'file', files: { '': { mode: 0o644, sha256: manifestHash(data) } } }
      readers.set(settingsId, () => {
        requireSource(sourceSettings(home).data?.equals(data), 'settings changed')
        return data
      })
    })
  else visit(settingsId)
  distinct([...published, ...Object.keys(items).sort()], (id, conflict) => {
    omitted[id] = 'path conflicts with ' + conflict
    delete items[id]
  })
  for (const [id, item] of Object.entries(items)) {
    if (item.kind === 'link' && !items[item.to]) {
      omitted[id] = 'link target is not shared'
      delete items[id]
    }
  }
  checkManifest({ schema: 1, setup: 'scan', key: 1, revision: 1, items })
  const read: ReadFiles = async (id, names) => {
    const item = items[id]
    const result = new Map<string, Buffer>()
    try {
      for (const name of names) {
        requireValid(item && item.kind !== 'link' && Object.hasOwn(item.files, name))
        result.set(name, readers.get(join(id, name))!())
      }
    } catch {
      throw new SyncError('Source changed or unreadable. Run agent-ops sync now.')
    }
    return result
  }
  return { items, read, omitted, modified, notes, logins }
}
