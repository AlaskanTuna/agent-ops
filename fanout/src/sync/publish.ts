import {
  existsSync,
  lstatSync,
  realpathSync,
  renameSync,
  symlinkSync,
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync
} from 'node:fs'
import { dirname, join, relative } from 'node:path'
import { writeDurable } from '../durable'
import { isStale } from '../lease'
import { readStartTicks } from '../exec'
import { nowMs } from '../clock'
import { checks, type Finding } from './checks'
import { restoreCatalog, catalogId, checkManifest, itemHash, itemKind, manifestHash, scan } from './items'
import { Repo, type Folders } from './repo'
import { sign, verify } from './trust'
import { SyncError, type Manifest, type Item } from './types'
import type { JoinCode } from './code'

export interface Source extends Folders {
  now?: boolean
  time?: number
}
export interface Setup extends Omit<JoinCode, 'hash' | 'revision'> {
  role: 'source'
  previous?: JoinCode
}
interface Active {
  manifest?: Manifest
  hash?: string
  publicKey?: string
  pending?: string
  missing?: Record<string, number>
  observed?: number
  accepted?: Record<string, string>
}
interface Held extends Finding {
  hash: string
}
export interface Result {
  state: 'published' | 'current' | 'waiting' | 'held'
  revision: number
  held: Record<string, Held>
  omitted: Record<string, string>
  removed: string[]
}
const json = (path: string) => JSON.parse(readFileSync(path, 'utf8'))
const hash = (item?: Item) => (item ? itemHash(item) : '')
function stop(reason: string): never {
  throw new SyncError(reason + '. Check fanout sync on the source, then run fanout sync now.')
}

function local(options: Source) {
  const { home, state, config } = options
  const setup: Setup = json(join(state, 'setup.json'))
  if (setup.role !== 'source') stop('This machine is not the source')
  cleanSnapshots(state)
  const path = join(state, 'active.json')
  const active: Active = existsSync(path) ? json(path) : {}
  if (active.manifest) {
    const m = checkManifest(active.manifest)
    if (m.setup !== setup.setup || m.key > setup.key || !active.hash) stop('Local setup does not match')
  }
  const save = () => writeDurable(path, JSON.stringify(active))
  const repo = new Repo({ home, state, config, address: setup.address })
  return { setup, active, save, repo }
}
type Context = ReturnType<typeof local>

async function signed(repo: Repo, head: string, key: string, pending?: string, replacement = key) {
  const [bytes, signature] = await repo.blobs(head, ['setup.json', 'setup.json.sig'])
  const hash = manifestHash(bytes)
  if (hash === pending) key = replacement
  verify(key, bytes, signature)
  const manifest = checkManifest(JSON.parse(new TextDecoder('utf8', { fatal: true }).decode(bytes)))
  return { manifest, hash, publicKey: key }
}

async function fetchSource({ setup, active, save, repo }: Context) {
  const head = repo.fetch(true)
  const previous = active.manifest ? active : setup.previous
  if (!head || !repo.has(head, 'setup.json')) {
    if (previous || (head && repo.has(head, 'setup.json.sig'))) stop('Remote setup manifest is missing')
  } else {
    const key = previous?.publicKey ?? setup.publicKey
    const remote = await signed(repo, head, key, active.pending, setup.publicKey)
    const m = remote.manifest
    if (m.setup !== setup.setup || m.key > setup.key) stop('Remote setup or signing key differs')
    if (active.pending === remote.hash) {
      Object.assign(active, remote)
    } else if (!previous || remote.hash !== previous.hash) {
      stop('Unexpected remote revision')
    } else if (!active.manifest) {
      if (m.key >= setup.key) stop('Replacement signing key must have a higher number')
      Object.assign(active, remote)
    }
  }
  delete active.pending
  save()
  return head
}

function cleanSnapshots(state: string) {
  for (const name of readdirSync(state)) {
    const match = /^snapshot-(\d+)-(\d+)-\w+$/.exec(name)
    if (match && isStale({ pid: Number(match[1]), startTicks: Number(match[2]) }))
      rmSync(join(state, name), { recursive: true, force: true })
  }
}

function snapshot(state: string) {
  return mkdtempSync(join(state, 'snapshot-' + process.pid + '-' + readStartTicks(process.pid) + '-'))
}

async function push(
  ctx: Context,
  head: string | undefined,
  options: Source,
  folder: string,
  items: Manifest['items'],
  changed: Set<string>
) {
  const { repo, active, setup, save } = ctx
  const revision = (active.manifest?.revision ?? 0) + 1
  const manifest = checkManifest({ schema: 1, setup: setup.setup, key: setup.key, revision, items })
  const bytes = Buffer.from(JSON.stringify(manifest) + '\n')
  const signature = sign(join(options.config, 'sign'), bytes)
  verify(setup.publicKey, bytes, signature)
  const entries: Parameters<Repo['commit']>[1] = []
  for (const [name, data] of [
    ['setup.json', bytes],
    ['setup.json.sig', signature]
  ] as const) {
    const path = join(folder, name)
    writeFileSync(path, data)
    entries.push({ name, path })
  }
  const expected = new Map<string, string>()
  for (const [id, item] of Object.entries(items)) {
    if (item.kind === 'link') continue
    for (const [name, file] of Object.entries(item.files)) {
      const path = join(id, name)
      expected.set('setup/' + path, file.sha256)
      entries.push({ name: 'setup/' + path, mode: file.mode, path: changed.has(id) ? join(folder, path) : undefined })
    }
  }
  const commit = repo.commit(head, entries)
  await repo.batch(commit, [...expected.keys()], (name, data) => {
    if (manifestHash(data) !== expected.get(name)) stop('Setup file hash mismatch')
  })
  active.pending = manifestHash(bytes)
  save()
  repo.push(commit)
  Object.assign(active, { manifest, hash: active.pending, publicKey: setup.publicKey })
  delete active.pending
  delete active.missing
  save()
}

async function run(options: Source, approve?: string): Promise<Result> {
  const { home, state, now, time = nowMs() } = options
  const ctx = local(options)
  const { active, setup, save } = ctx
  const fetched = !!active.pending || (!active.manifest && !!setup.previous)
  let head = fetched ? await fetchSource(ctx) : undefined
  const old = active.manifest?.items ?? {}
  const { items, modified, read, omitted } = scan(home, true)
  const held: Record<string, Held> = {}
  const notice = join(state, 'notice.json')
  if (approve !== undefined) {
    itemKind(approve)
    const last = json(notice).held?.[approve]
    if (!last || !items[approve] || hash(items[approve]) !== last.hash) stop('Held item changed or not found')
    active.accepted ??= {}
    active.accepted[approve] = last.hash
    save()
  }
  const changed = new Set(Object.keys(items).filter((id) => hash(items[id]) !== hash(old[id])))
  const removed: string[] = []
  for (const id of Object.keys(old)) {
    if (items[id]) continue
    if (Object.keys(omitted).some((path) => id === path || id.startsWith(path + '/'))) items[id] = old[id]
    else removed.push(id)
  }
  function result(status: Result['state']): Result {
    const out = { state: status, revision: active.manifest?.revision ?? 0, held, omitted, removed }
    writeDurable(notice, JSON.stringify(out))
    return out
  }
  const replacing = !!active.manifest && active.manifest.key !== setup.key
  if (!changed.size && !removed.length && !replacing && active.manifest) {
    if (active.missing) {
      delete active.missing
      save()
    }
    return result('current')
  }
  if (!now) {
    if (removed.length > 3) return result('held')
    const gap = time - (active.observed ?? 0)
    const missing = gap >= 0 && gap <= 7200000 ? active.missing : {}
    active.missing = Object.fromEntries(removed.map((id) => [id, missing?.[id] ?? time]))
    active.observed = time
    save()
    if (
      [...Object.values(active.missing), ...Array.from(changed, (id) => modified[id])].some((t) => time - t < 1800000)
    )
      return result('waiting')
  }
  const folder = snapshot(state)
  try {
    for (const id of changed) {
      const item = items[id]
      if (item.kind === 'link') continue
      for (const [name, file] of Object.entries(item.files)) {
        const path = join(folder, id, name)
        mkdirSync(dirname(path), { recursive: true })
        writeFileSync(path, (await read(id, [name])).get(name)!, { flag: 'wx' })
        file.sha256 = manifestHash(readFileSync(path))
      }
    }
    let problems = checks(folder, items, [...changed])
    while (true) {
      const before = changed.size
      for (const [id, problem] of Object.entries(problems)) {
        const digest = hash(items[id])
        if (active.accepted?.[id] === digest) continue
        held[id] = { ...problem, hash: digest }
        changed.delete(id)
        if (old[id]) items[id] = old[id]
        else delete items[id]
      }
      for (const [id, item] of Object.entries(items)) {
        if (item.kind === 'link' && !items[item.to]) {
          held[id] = { rule: 'target not shared', file: id, hash: hash(item) }
          changed.delete(id)
          const prior = old[id]
          if (prior && (prior.kind !== 'link' || items[prior.to])) items[id] = prior
          else delete items[id]
        }
      }
      if (!changed.size || changed.size === before) break
      problems = checks(folder, items, [...changed], false)
    }
    if (!changed.size && !removed.length && !replacing && Object.keys(held).length) return result('held')
    if (!fetched) head = await fetchSource(ctx)
    await push(ctx, head, options, folder, items, changed)
    return result('published')
  } finally {
    rmSync(folder, { recursive: true, force: true })
  }
}

async function guarded<T>(work: () => Promise<T>) {
  try {
    return await work()
  } catch (e) {
    if (e instanceof SyncError) throw e
    stop('Could not read or write the sync setup')
  }
}
export function publish(options: Source): Promise<Result> {
  return guarded(() => run(options))
}
export function accept(id: string, options: Folders): Promise<Result> {
  return guarded(() => run({ ...options, now: true }, id))
}

function destination(home: string, id: string) {
  const path = join(home, id === catalogId ? '.config/agent-ops/catalog.csv' : id)
  let parent = dirname(path)
  while (!lstatSync(parent, { throwIfNoEntry: false })) parent = dirname(parent)
  const root = realpathSync(home)
  if (!realpathSync(parent).startsWith(root + '/') && realpathSync(parent) !== root)
    stop('Undo path leaves the home folder')
  return path
}

async function restore(options: Folders) {
  const { home, state } = options
  const ctx = local(options)
  const head = await fetchSource(ctx)
  const { repo, active, setup } = ctx
  const current = active.manifest
  if (!head || !current) stop('No published setup')
  const previous = repo.history(head)[1]
  if (!previous) stop('No earlier revision')
  const { manifest } = await signed(repo, previous, setup.publicKey)
  if (manifest.setup !== setup.setup || manifest.key !== setup.key || manifest.revision !== current.revision - 1)
    stop('Unexpected previous revision')
  const ids = new Set([...Object.keys(manifest.items), ...Object.keys(current.items)])
  const changed = [...ids].filter((id) => hash(current.items[id]) !== hash(manifest.items[id]))
  const folder = snapshot(state)
  try {
    const raw = join(folder, 'raw')
    mkdirSync(raw)
    const files = new Map<string, { sha256: string; mode: number; render: boolean }>()
    for (const id of changed) {
      const item = manifest.items[id]
      if (!item) continue
      const path = join(folder, id)
      if (item.kind === 'link') {
        mkdirSync(dirname(path), { recursive: true })
        symlinkSync(relative(dirname(id), item.to), path)
      } else
        for (const [name, file] of Object.entries(item.files)) {
          files.set('setup/' + join(id, name), { ...file, render: item.kind === 'file' && id !== catalogId })
        }
    }
    await repo.batch(previous, [...files.keys()], (name, data) => {
      const { sha256, mode, render } = files.get(name)!
      if (manifestHash(data) !== sha256) stop('Previous file hash mismatch')
      const id = name.slice('setup/'.length)
      const snapshot = join(raw, id)
      mkdirSync(dirname(snapshot), { recursive: true })
      writeFileSync(snapshot, data, { flag: 'wx' })
      const path = join(folder, id)
      mkdirSync(dirname(path), { recursive: true })
      writeFileSync(path, render ? data.toString().replaceAll('@HOME@', () => home) : data, { flag: 'wx' })
      chmodSync(path, mode)
    })
    const local = scan(home, true)
    const moves = changed.filter((id) => {
      const path = destination(home, id)
      if (!local.items[id] && lstatSync(path, { throwIfNoEntry: false })) stop('Unmanaged item blocks undo')
      if (hash(local.items[id]) === hash(manifest.items[id])) return false
      if (hash(local.items[id]) !== hash(current.items[id])) stop('Local edit blocks undo')
      return true
    })
    if (moves.includes(catalogId) && manifest.items[catalogId]) {
      const csv = join(folder, catalogId)
      const path = destination(home, catalogId)
      if (local.items[catalogId])
        writeFileSync(csv, restoreCatalog(readFileSync(path, 'utf8'), readFileSync(csv, 'utf8')))
      chmodSync(csv, 0o600)
    }
    const backups = join(state, 'backups')
    mkdirSync(backups, { recursive: true, mode: 0o700 })
    const backup = mkdtempSync(join(backups, nowMs() + '-'))
    for (const id of moves) {
      const path = destination(home, id)
      const saved = join(backup, id)
      if (local.items[id]) {
        mkdirSync(dirname(saved), { recursive: true })
        renameSync(path, saved)
      }
      if (manifest.items[id]) {
        mkdirSync(dirname(path), { recursive: true })
        try {
          renameSync(join(folder, id), path)
        } catch (error) {
          if (local.items[id]) renameSync(saved, path)
          throw error
        }
      }
    }
    await push(ctx, head, options, raw, manifest.items, new Set(changed))
    const out: Result = {
      state: 'published',
      revision: current.revision + 1,
      held: {},
      omitted: local.omitted,
      removed: changed.filter((id) => !manifest.items[id])
    }
    writeDurable(join(state, 'notice.json'), JSON.stringify(out))
    return { ...out, backup }
  } finally {
    rmSync(folder, { recursive: true, force: true })
  }
}

export function undo(options: Folders): Promise<Result & { backup: string }> {
  return guarded(() => restore(options))
}
