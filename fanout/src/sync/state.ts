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
  unlinkSync
} from 'node:fs'
import { dirname, join, relative, sep } from 'node:path'
import { writeDurable } from '../durable'
import { readStartTicks } from '../exec'
import { isStale } from '../lease'
import { homeDir } from '../paths'
import { scrubNote } from '../scrub'
import { encode, type JoinCode } from './code'
import { checkManifest, itemKind } from './items'
import { address } from './repo'
import { SyncError, type Manifest } from './types'

type Revision = Pick<JoinCode, 'revision' | 'hash'>

export interface Setup {
  role: 'source' | 'receiver'
  address: string
  setup: string
  publicKey: string
  key: number
  paused?: boolean
  joined?: Revision
  previous?: JoinCode
}

export interface Active {
  transaction: string
  manifest: Manifest
  last: Record<string, string>
  owned: string[]
  originals?: string[]
  deferred?: string[]
  kept: string[]
  held: string[]
}

export interface Step {
  id: string
  before: string | null
  after: string | null
  whole?: boolean
}

export interface Journal {
  settings?: 'take' | 'apply'
  hash?: string
  active: Active
  steps: Step[]
}

interface State {
  'settings-state': Record<string, string>
  setup: Setup
  seen: Record<string, Record<number, Revision>>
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

function revisionOk(v: unknown) {
  return fields(v, 'hash revision') && digest(v.hash) && positive(v.revision)
}

const setupId = (v: unknown) => typeof v === 'string' && /^[\w-]{1,128}$/.test(v)

function activeOk(v: unknown): v is Active {
  if (!object(v)) return false
  const { originals, deferred = [], ...base } = v
  if (
    !fields(base, 'held kept last manifest owned transaction') ||
    !Array.isArray(deferred) ||
    !deferred.every((id) => path(id) && itemKind(id)) ||
    !transaction(v.transaction) ||
    !Array.isArray(v.owned) ||
    !object(v.last) ||
    !Array.isArray(v.kept) ||
    !Array.isArray(v.held)
  )
    return false
  const items = checkManifest(v.manifest).items
  const ids = [...v.kept, ...v.held]
  const last = v.last
  const listed = (id: string) => Object.hasOwn(items, id) || deferred.includes(id)
  const known = (id: string) => listed(id) || (ids.includes(id) && !!itemKind(id) && Object.hasOwn(last, id))
  return (
    v.owned.every((id) => path(id) && listed(id)) &&
    (originals === undefined || (Array.isArray(originals) && originals.every((id) => path(id) && listed(id)))) &&
    new Set(ids).size === ids.length &&
    ids.every((id) => path(id) && known(id)) &&
    Object.entries(v.last).every(([id, hash]) => known(id) && digest(hash))
  )
}

function valid(key: keyof State, v: unknown): boolean {
  switch (key) {
    case 'setup': {
      if (!object(v)) return false
      const { paused, joined, previous, ...base } = v
      return (
        fields(base, 'address key publicKey role setup') &&
        (base.role === 'receiver' || base.role === 'source') &&
        !!address(base.address) &&
        text(base.publicKey) &&
        setupId(base.setup) &&
        positive(base.key) &&
        (paused === undefined || typeof paused === 'boolean') &&
        (joined === undefined || revisionOk(joined)) &&
        (previous === undefined || (base.role === 'source' && !!encode(previous as JoinCode)))
      )
    }
    case 'settings-state':
      return object(v) && Object.values(v).every(digest)
    case 'seen':
      return (
        object(v) &&
        Object.entries(v).every(
          ([id, keys]) =>
            setupId(id) &&
            object(keys) &&
            Object.entries(keys).every(
              ([key, value]) => positive(Number(key)) && String(Number(key)) === key && revisionOk(value)
            )
        )
      )
    case 'notice':
      return fields(v, 'messages') && Array.isArray(v.messages) && v.messages.every(text)
    case 'active':
      return activeOk(v)
    case 'journal': {
      if (!object(v)) return false
      const { settings, ...base } = v
      if (
        (settings !== undefined && settings !== 'take' && settings !== 'apply') ||
        !(fields(base, 'active steps') || (fields(base, 'active hash steps') && digest(v.hash))) ||
        !activeOk(v.active) ||
        !Array.isArray(v.steps)
      )
        return false
      const { last, manifest } = v.active
      return (
        v.steps.every(
          (s) =>
            (fields(s, 'after before id') ||
              (fields(s, 'after before id whole') && s.whole === true && s.before !== null)) &&
            path(s.id) &&
            !!itemKind(s.id) &&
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
  ensureDir(dirname(dir))
  mkdirSync(dir, { mode: 0o700 })
  flush(dirname(dir))
}

export function insideHome(path: string) {
  const root = realpathSync(homeDir())
  try {
    const target = realpathSync(path)
    return target === root || target.startsWith(root + sep)
  } catch {
    return false
  }
}

export function checkParent(file: string, allowBlocked = false) {
  let parent = homeDir()
  for (const part of relative(parent, dirname(file)).split(sep)) {
    if (part === '..') throw Error()
    parent = join(parent, part)
    const entry = lstatSync(parent, { throwIfNoEntry: false })
    if (!entry) break
    if (!entry.isDirectory()) {
      if (allowBlocked) return false
      throw new SyncError('Parent folder is a link or not a directory. Fix it and run agent-ops sync now.')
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
  throw new SyncError(`Cannot read ${key}.json. Restore it and run agent-ops sync now.`)
}

export function writeState<K extends keyof State>(key: K, value: State[K]) {
  try {
    if (!valid(key, value)) throw Error()
    prepare()
    const data = key === 'notice' ? { messages: (value as State['notice']).messages.map(scrubNote) } : value
    writeDurable(join(stateDir(), key + '.json'), JSON.stringify(data))
    flush(stateDir())
  } catch {
    throw new SyncError(`Cannot write ${key}.json. Check disk space and permissions and run agent-ops sync now.`)
  }
}

function checkedSeen(
  { setup, key, revision }: Pick<Manifest, 'setup' | 'key' | 'revision'>,
  hash: string,
  joined?: Revision
) {
  const seen = readState('seen') ?? {}
  const keys = Object.hasOwn(seen, setup) ? seen[setup] : {}
  for (const prior of [joined, keys[key]]) {
    if (!prior) continue
    if (revision < prior.revision) throw new SyncError('Older sync revision. Check agent-ops sync on the source.')
    if (revision === prior.revision && hash !== prior.hash)
      throw new SyncError('Conflicting manifest hash for this revision. Check agent-ops sync on the source.')
  }
  return { seen, keys }
}

export function checkKey({ setup, key }: Pick<Setup, 'setup' | 'key'>) {
  const seen = readState('seen')
  const prior = readState('setup')
  if (
    (prior?.setup === setup && prior.key > key) ||
    (seen && Object.hasOwn(seen, setup) && Object.keys(seen[setup]).some((n) => Number(n) > key))
  )
    throw new SyncError('Older signing key. Run agent-ops sync code on the source.')
}

export function checkRevision(manifest: Manifest, hash: string, setup: Setup | undefined) {
  if (setup?.role !== 'receiver' || manifest.setup !== setup.setup)
    throw new SyncError('Different setup ID. Check agent-ops sync on the source.')
  if (manifest.key !== setup.key)
    throw new SyncError('Different signing key number. Run agent-ops sync code on the source.')
  checkKey(manifest)
  checkedSeen(manifest, hash, setup.joined)
}

export function recordSeen(setup: string, key: number, revision: number, hash: string) {
  const { seen, keys } = checkedSeen({ setup, key, revision }, hash)
  const prior = keys[key]
  if (prior?.revision !== revision) writeState('seen', { ...seen, [setup]: { ...keys, [key]: { revision, hash } } })
}

export async function locked<T>(work: () => Promise<T> | T): Promise<T> {
  let fd: number | undefined
  const flock = Bun.which('flock', { PATH: process.env.PATH })
  if (!flock) throw new SyncError('Cannot lock sync. Install flock and run agent-ops sync now.')
  const lock = join(stateDir(), 'lock')
  try {
    prepare()
    fd = openSync(stateDir(), 'r')
    // Serialize stale-owner removal too. The kernel drops this lock on exit.
    if (Bun.spawnSync([flock, '-n', '0'], { stdin: fd }).exitCode !== 0) throw Error()
    let owner
    try {
      owner = JSON.parse(readFileSync(lock, 'utf8'))
    } catch {}
    if (owner && !isStale(owner)) throw Error()
    writeDurable(lock, JSON.stringify({ pid: process.pid, startTicks: readStartTicks(process.pid) }))
  } catch {
    if (fd !== undefined) closeSync(fd)
    throw new SyncError('Cannot lock sync. Wait for the other run and retry agent-ops sync now.')
  }
  try {
    return await work()
  } finally {
    try {
      unlinkSync(lock)
    } catch {
      throw new SyncError('Cannot release sync lock. Check state folder permissions and run agent-ops sync now.')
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

const personalMarker = (name: string) => join(stateDir(), 'backups', name, '.personal')

export function markPersonal(name: string, ids: string[]) {
  const marker = personalMarker(name)
  const existing = lstatSync(marker, { throwIfNoEntry: false })?.isFile()
    ? readFileSync(marker, 'utf8').split('\n')
    : []
  writeDurable(marker, [...new Set([...existing, ...ids])].join('\n'))
  flush(dirname(marker))
}

export function personalVersions() {
  let count = 0
  for (const name of backups()) {
    const marker = personalMarker(name)
    if (!lstatSync(marker, { throwIfNoEntry: false })?.isFile()) continue
    for (const id of readFileSync(marker, 'utf8').split('\n'))
      if (path(id) && lstatSync(join(dirname(marker), id), { throwIfNoEntry: false })) count++
  }
  return count
}

export function pruneBackups() {
  let routine = 0
  for (const name of backups()) {
    if (lstatSync(personalMarker(name), { throwIfNoEntry: false })) continue
    if (++routine > 10) rmSync(join(stateDir(), 'backups', name), { recursive: true })
  }
}
