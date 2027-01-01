import {
  chmodSync,
  closeSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  unlinkSync
} from 'node:fs'
import { dirname, join, relative, sep } from 'node:path'
import { writeDurable } from '../durable'
import { readStartTicks } from '../exec'
import { isStale } from '../lease'
import { homeDir } from '../paths'
import { scrubNote } from '../scrub'
import { SyncError, type Manifest } from './types'

export interface Setup {
  role: 'source' | 'receiver'
  repository: string
  setup: string
  publicKey: string
  key: number
  paused?: boolean
}

export interface Active {
  transaction: string
  manifest: Manifest
  last: Record<string, string>
  kept: string[]
  held: string[]
}

export interface Step {
  id: string
  before: string | null
  after: string | null
}

export interface Journal {
  active: Active
  steps: Step[]
}

interface State {
  setup: Setup
  active: Active
  journal: Journal
  notice: { messages: string[] }
}

export const stateDir = () => join(homeDir(), '.local/share/agent-ops/sync')

function object(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && Object.getPrototypeOf(v) === Object.prototype
}

function fields(v: unknown, keys: string): v is Record<string, unknown> {
  return object(v) && Object.keys(v).sort().join(' ') === keys && Object.keys(v).length === keys.split(' ').length
}

const positive = (n: unknown) => Number.isSafeInteger(n) && Number(n) > 0
const text = (s: unknown): s is string => typeof s === 'string' && !!s.trim() && !/[\x00-\x1f\x7f]/.test(s)
const path = (s: unknown): s is string =>
  text(s) && !s.includes('\\') && s.split('/').every((p) => p && p !== '.' && p !== '..')
const digest = (s: unknown) => typeof s === 'string' && /^[a-f0-9]{64}$/.test(s)
const transaction = (s: unknown) => typeof s === 'string' && /^[1-9]\d{0,19}$/.test(s)

function distinct(paths: string[]): boolean {
  const all = new Set(paths)
  if (all.size !== paths.length) return false
  for (const name of paths)
    for (let i = name.indexOf('/'); i >= 0; i = name.indexOf('/', i + 1)) if (all.has(name.slice(0, i))) return false
  return true
}

function manifestOk(v: unknown): v is Manifest {
  if (
    !fields(v, 'items key revision schema setup') ||
    v.schema !== 1 ||
    !positive(v.key) ||
    !positive(v.revision) ||
    !text(v.setup) ||
    !object(v.items) ||
    !distinct(Object.keys(v.items))
  )
    return false
  const items = v.items
  let count = 0
  for (const [id, item] of Object.entries(items)) {
    if (!path(id) || !object(item)) return false
    if (item.kind === 'link') {
      if (!fields(item, 'kind to') || !path(item.to) || !Object.hasOwn(items, item.to)) return false
      count++
    } else {
      if (!fields(item, 'files kind') || !object(item.files)) return false
      const names = Object.keys(item.files)
      if (item.kind === 'skill') {
        if (!names.includes('SKILL.md') || !names.every(path) || !distinct(names)) return false
      } else if (item.kind !== 'file' || names.length !== 1 || names[0] !== '') return false
      for (const file of Object.values(item.files)) {
        if (!fields(file, 'mode sha256') || !digest(file.sha256) || (file.mode !== 0o644 && file.mode !== 0o755))
          return false
      }
      count += names.length
    }
    if (count > 10000) return false
  }
  const done = new Set<string>()
  for (let id of Object.keys(items)) {
    const chain = new Set<string>()
    while (!done.has(id)) {
      if (chain.has(id)) return false
      chain.add(id)
      const item = items[id] as Manifest['items'][string]
      if (item.kind !== 'link') break
      id = item.to
    }
    for (const name of chain) done.add(name)
  }
  return true
}

export function checkManifest(value: unknown): asserts value is Manifest {
  if (!manifestOk(value)) throw new SyncError('Invalid sync manifest. Check the source and run fanout sync now.')
}

function activeOk(v: unknown): v is Active {
  if (
    !fields(v, 'held kept last manifest transaction') ||
    !transaction(v.transaction) ||
    !manifestOk(v.manifest) ||
    !object(v.last) ||
    !Array.isArray(v.kept) ||
    !Array.isArray(v.held)
  )
    return false
  const items = v.manifest.items
  const ids = [...v.kept, ...v.held]
  return (
    new Set(ids).size === ids.length &&
    ids.every((id) => path(id) && Object.hasOwn(items, id)) &&
    Object.entries(v.last).every(([id, hash]) => Object.hasOwn(items, id) && digest(hash))
  )
}

function valid(key: keyof State, v: unknown): boolean {
  switch (key) {
    case 'setup':
      return (
        (fields(v, 'key publicKey repository role setup') ||
          (fields(v, 'key paused publicKey repository role setup') && typeof v.paused === 'boolean')) &&
        (v.role === 'receiver' || v.role === 'source') &&
        text(v.repository) &&
        !/:\/\/[^/]*:[^/]*@/.test(v.repository) &&
        text(v.publicKey) &&
        text(v.setup) &&
        positive(v.key)
      )
    case 'notice':
      return fields(v, 'messages') && Array.isArray(v.messages) && v.messages.every(text)
    case 'active':
      return activeOk(v)
    case 'journal': {
      if (!fields(v, 'active steps') || !activeOk(v.active) || !Array.isArray(v.steps)) return false
      const { last, manifest } = v.active
      return (
        v.steps.every(
          (s) =>
            fields(s, 'after before id') &&
            path(s.id) &&
            (s.before === null || digest(s.before)) &&
            s.before !== s.after &&
            (s.after === null ? !Object.hasOwn(manifest.items, s.id) : digest(s.after) && last[s.id] === s.after)
        ) && distinct(v.steps.map((s) => s.id))
      )
    }
  }
}

export function flush(dir: string) {
  const fd = openSync(dir, 'r')
  try {
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
}

export function ensureDir(dir: string) {
  if (dir === homeDir() || lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) return
  if (statSync(dir, { throwIfNoEntry: false })?.isDirectory()) {
    checkInside(dir)
    return
  }
  ensureDir(dirname(dir))
  mkdirSync(dir, { mode: 0o700 })
  flush(dirname(dir))
}

export function checkInside(path: string) {
  const root = realpathSync(homeDir())
  const target = realpathSync(path)
  if (target !== root && !target.startsWith(root + sep))
    throw new SyncError('Link leads outside home. Move the link and retry fanout sync now.')
}

export function checkParent(file: string, allowBlocked = false) {
  let parent = homeDir()
  for (const part of relative(parent, dirname(file)).split(sep)) {
    if (part === '..') throw Error()
    parent = join(parent, part)
    const entry = lstatSync(parent, { throwIfNoEntry: false })
    if (!entry) break
    if (entry.isSymbolicLink()) checkInside(parent)
    if (!entry.isDirectory() && !statSync(parent).isDirectory()) {
      if (allowBlocked) return false
      throw Error()
    }
  }
  return true
}

function prepare() {
  checkParent(stateDir())
  if (lstatSync(stateDir(), { throwIfNoEntry: false })?.isSymbolicLink()) throw Error()
  ensureDir(stateDir())
  chmodSync(stateDir(), 0o700)
}

export function readState<K extends keyof State>(key: K): State[K] | undefined {
  try {
    const file = join(stateDir(), key + '.json')
    checkParent(file)
    const stat = lstatSync(file, { throwIfNoEntry: false })
    if (!stat) return
    if (!stat.isFile()) throw Error()
    const value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(readFileSync(file)))
    if (valid(key, value)) return value
  } catch {}
  throw new SyncError(`Cannot read ${key}.json. Restore it and run fanout sync now.`)
}

export function writeState<K extends keyof State>(key: K, value: State[K]) {
  try {
    if (!valid(key, value)) throw Error()
    prepare()
    const data = key === 'notice' ? { messages: (value as State['notice']).messages.map(scrubNote) } : value
    writeDurable(join(stateDir(), key + '.json'), JSON.stringify(data))
    flush(stateDir())
  } catch {
    throw new SyncError(`Cannot write ${key}.json. Check disk space and permissions and run fanout sync now.`)
  }
}

export async function locked<T>(work: () => Promise<T> | T): Promise<T> {
  let fd: number | undefined
  const lock = join(stateDir(), 'lock')
  try {
    prepare()
    fd = openSync(stateDir(), 'r')
    // Serialize stale-owner removal too. The kernel drops this lock on exit.
    if (Bun.spawnSync(['flock', '-n', '0'], { stdin: fd }).exitCode !== 0) throw Error()
    let owner
    try {
      owner = JSON.parse(readFileSync(lock, 'utf8'))
    } catch {}
    if (owner && !isStale(owner)) throw Error()
    writeDurable(lock, JSON.stringify({ pid: process.pid, startTicks: readStartTicks(process.pid) }))
  } catch {
    if (fd !== undefined) closeSync(fd)
    throw new SyncError('Cannot lock sync. Wait for the other run and retry fanout sync now.')
  }
  try {
    return await work()
  } finally {
    try {
      unlinkSync(lock)
    } catch {
      throw new SyncError('Cannot release sync lock. Check state folder permissions and run fanout sync now.')
    } finally {
      closeSync(fd)
    }
  }
}

export function backups(): string[] {
  const dir = join(stateDir(), 'backups')
  if (!lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) return []
  return readdirSync(dir, { withFileTypes: true })
    .filter((e) => e.isDirectory() && transaction(e.name))
    .map((e) => e.name)
    .sort((a, b) => b.length - a.length || b.localeCompare(a))
}

export function pruneBackups() {
  for (const name of backups().slice(10)) rmSync(join(stateDir(), 'backups', name), { recursive: true })
}
