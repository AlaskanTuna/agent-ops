import {
  existsSync,
  lstatSync,
  realpathSync,
  readlinkSync,
  symlinkSync,
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync
} from 'node:fs'
import { basename, dirname, join, relative } from 'node:path'
import { writeDurable } from '../durable'
import { isStale } from '../lease'
import { readStartTicks } from '../exec'
import { nowMs } from '../clock'
import { checks, type Finding } from './checks'
import {
  privateOnly,
  restoreCatalog,
  catalogId,
  checkManifest,
  itemHash,
  itemKind,
  manifestLimit,
  manifestHash,
  scan
} from './items'
import { Repo, type Folders } from './repo'
import { settingsId, applySettings, removeTemporary, rollbackConfig, sourceSettings } from './settings'
import { move } from './apply'
import { diskHash } from './hash'
import { invalidNotes, render } from './render'
import { sign, verify } from './trust'
import { SyncError, type Manifest, type Item } from './types'
import { flush, readState, type Setup } from './state'

export interface Source extends Folders {
  initial?: { setup: Setup; activate: () => void }
  now?: boolean
  time?: number
}
interface Revision {
  revision: number
  hash: string
  commit: string
}
interface UndoStep {
  id: string
  before: string | null
  after: string | null
}
interface Active {
  localSettings?: string
  undo?: {
    localSettings?: string
    backup: string
    steps: UndoStep[]
    settings?: string
    configs?: { id: string; before: string; after: string }[]
  }
  manifest?: Manifest
  hash?: string
  commit?: string
  publicKey?: string
  previous?: Revision & { publicKey: string }
  pending?: Revision
  protected?: string[]
  missing?: Record<string, number>
  observed?: number
  secrets?: Record<string, Held>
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
  pendingRemovals?: string[]
}
const json = (path: string) => JSON.parse(readFileSync(path, 'utf8'))
const hash = (item?: Item) => (item ? itemHash(item) : '')
const settingsHash = (item?: Item) => (item?.kind === 'file' ? item.files[''].sha256 : '')
function stop(reason: string): never {
  throw new SyncError(reason + '. Check agent-ops sync on the source, then run agent-ops sync now.')
}

function context(options: Source) {
  const { home, state, config } = options
  const prior = readState('setup')
  const setup = options.initial?.setup ?? prior
  if (setup?.role !== 'source') stop('This machine is not the source')
  cleanSnapshots(state)
  const path = join(state, 'source.json')
  const active: Active = prior?.role === 'source' && existsSync(path) ? json(path) : {}
  if (active.manifest) {
    const m = checkManifest(active.manifest)
    if (m.setup !== setup.setup || m.key > setup.key || !active.hash || !active.commit || !active.publicKey)
      stop('Local setup does not match')
  }
  const save = () => {
    writeDurable(path, JSON.stringify(active))
    flush(state)
  }
  const repo = new Repo({ home, state, config, address: setup.address })
  return { setup, active, save, repo, home }
}
type Context = ReturnType<typeof context>

async function signed(repo: Repo, head: string, key: string, pending?: string, replacement = key) {
  const [bytes, signature] = await repo.blobs(head, ['setup.json', 'setup.json.sig'])
  const hash = manifestHash(bytes)
  if (hash === pending) key = replacement
  verify(key, bytes, signature)
  try {
    const manifest = checkManifest(JSON.parse(new TextDecoder('utf8', { fatal: true }).decode(bytes)))
    return { manifest, hash, publicKey: key }
  } catch {
    stop('Cannot read the signed setup.json')
  }
}

function record(ctx: Context, manifest: Manifest, revision: Revision, publicKey: string) {
  const { active, repo, save } = ctx
  if (active.manifest) {
    active.previous = {
      revision: active.manifest.revision,
      commit: active.commit!,
      hash: active.hash!,
      publicKey: active.publicKey!
    }
    repo.pin('previous', active.commit)
  }
  repo.pin('current', revision.commit)
  Object.assign(active, { manifest, hash: revision.hash, commit: revision.commit, publicKey })
  delete active.pending
  if (active.undo) active.localSettings = active.undo.localSettings
  delete active.undo
  save()
  repo.pin('pending')
}

async function fetchSource(ctx: Context) {
  const { setup, active, save, repo } = ctx
  const head = repo.fetch(true)
  const previous = active.manifest
    ? { ...active.manifest, hash: active.hash, publicKey: active.publicKey }
    : setup.previous
  if (!head || !repo.has(head, 'setup.json')) {
    if (previous || (head && repo.has(head, 'setup.json.sig'))) stop('Remote setup manifest is missing')
  } else {
    const remote = await signed(
      repo,
      head,
      previous?.publicKey ?? setup.publicKey,
      active.pending?.hash,
      setup.publicKey
    )
    const { manifest: m, hash } = remote
    if (m.setup !== setup.setup) stop('Remote setup differs')
    if (previous && m.revision < previous.revision) stop('Remote revision is older. A backup may have been restored')
    if (
      active.pending &&
      hash === active.pending.hash &&
      m.revision === active.pending.revision &&
      m.key === setup.key
    ) {
      record(ctx, m, active.pending, setup.publicKey)
      return head
    }
    if (!previous || hash !== previous.hash || m.revision !== previous.revision || m.key !== previous.key)
      stop('Unexpected remote revision from another source')
    if (!active.manifest) {
      if (setup.previous?.setup !== m.setup || setup.previous.address !== setup.address || m.key + 1 !== setup.key)
        stop('Replacement signing key does not match the previous setup')
      const receiver = readState('active')
      if (receiver) {
        if (
          receiver.manifest.setup !== m.setup ||
          receiver.manifest.key !== m.key ||
          receiver.manifest.revision !== m.revision
        )
          stop('Receiver state does not match the previous setup')
        active.protected = [...receiver.held, ...receiver.kept]
        if (m.items[catalogId] || !gone(ctx.home, catalogId)) active.protected.push(catalogId)
        if (localSettings(ctx.home) !== settingsHash(m.items[settingsId])) active.protected.push(settingsId)
      }
      record(ctx, m, { commit: head, revision: m.revision, hash }, remote.publicKey)
      return head
    }
    // Same signed setup, other files: someone changed the repository by hand. Put the published files back on top.
    if (head !== active.commit) return repo.restore(head, active.commit!)
  }
  if (active.pending) {
    delete active.pending
    save()
    repo.pin('pending')
  }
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
  if (bytes.length > manifestLimit) stop('Cannot publish setup.json larger than 5 MB')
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
  repo.pin('pending', commit)
  active.pending = { revision, hash: manifestHash(bytes), commit }
  save()
  options.initial?.activate()
  repo.push(commit)
  record(ctx, manifest, active.pending, setup.publicKey)
}

async function run(options: Source, approve?: string): Promise<Result> {
  const { home, state, now, time = nowMs() } = options
  const ctx = context(options)
  const { active, setup, save } = ctx
  const fetched = !!active.pending || (!active.manifest && !!setup.previous)
  let head = fetched ? await fetchSource(ctx) : undefined
  rollback(ctx, options)
  const old = active.manifest?.items ?? {}
  const { items, modified, read, omitted, logins } = scan(home, true, Object.keys(old))
  if (active.localSettings !== undefined && !omitted[settingsId]) {
    if (settingsHash(items[settingsId]) === active.localSettings) {
      if (old[settingsId]) items[settingsId] = old[settingsId]
      else delete items[settingsId]
    } else {
      delete active.localSettings
      save()
    }
  }
  const held: Record<string, Held> = {}
  for (const [id, file] of Object.entries(logins)) held[id] = { file, rule: 'login file', hash: '' }
  for (const [id, rule] of Object.entries(omitted)) if (rule === invalidNotes) held[id] = { rule, file: id, hash: '' }
  const notice = join(state, 'notice.json')
  const previous: Record<string, Held> = existsSync(notice) ? (json(notice).held ?? {}) : {}
  if (approve !== undefined) {
    itemKind(approve)
    if (logins[approve]) stop('Cannot accept a login file. Remove it')
    const last = previous[approve]
    const deletion = active.protected?.includes(approve) && !omitted[approve] && gone(home, approve)
    if (!last || (!items[approve] && !deletion) || hash(items[approve]) !== last.hash)
      stop('Held item changed or not found')
    active.protected = active.protected?.filter((id) => id !== approve)
    active.accepted ??= {}
    active.accepted[approve] = last.hash
    save()
  }
  for (const id of active.protected ?? []) {
    if (!held[id]) held[id] = { rule: 'held or kept on receiver', file: id, hash: hash(items[id]) }
    if (old[id]) items[id] = old[id]
    else delete items[id]
  }
  const changed = new Set(Object.keys(items).filter((id) => hash(items[id]) !== hash(old[id])))
  const removed = new Set<string>()
  const waiting = new Set<string>()
  function retain(id: string) {
    changed.delete(id)
    removed.delete(id)
    if (old[id]) items[id] = old[id]
    else delete items[id]
  }
  for (const id of Object.keys(old)) {
    if (items[id]) continue
    if (!Object.keys(omitted).some((path) => id === path || id.startsWith(path + '/')) && gone(home, id)) {
      removed.add(id)
    } else {
      omitted[id] ??= 'unreadable source'
      retain(id)
    }
  }
  const pendingRemovals: string[] = []
  for (const id of changed) {
    const digest = hash(items[id])
    if (settingsHash(items[id]) !== manifestHash(new Uint8Array()) || !old[id]) continue
    if (active.accepted?.[id] === digest) continue
    held[id] = { rule: 'empty file', file: id, hash: digest }
    retain(id)
  }
  for (const id of changed) {
    const prior = active.secrets?.[id] ?? previous[id]
    if (prior?.rule === 'possible secret' && prior.hash === hash(items[id]) && active.accepted?.[id] !== prior.hash) {
      held[id] = prior
      retain(id)
    } else if (approve !== undefined && id !== approve) {
      if (previous[id]?.hash === hash(items[id])) held[id] = previous[id]
      retain(id)
    }
  }
  if (approve !== undefined) {
    for (const id of removed) {
      if (id === approve) continue
      pendingRemovals.push(id)
      retain(id)
    }
  }
  function result(status: Result['state']): Result {
    const out: Result = {
      state: status,
      revision: active.manifest?.revision ?? 0,
      held,
      omitted,
      removed: [...removed]
    }
    if (status === 'held') {
      // A removal guard can stop the scan before it rechecks previously held edits.
      for (const id of changed) if (previous[id]?.hash === hash(items[id])) held[id] ??= previous[id]
    }
    if (pendingRemovals.length > 3) out.pendingRemovals = pendingRemovals
    writeDurable(notice, JSON.stringify(out))
    return out
  }
  const replacing = !!active.manifest && active.manifest.key !== setup.key
  if (approve === undefined && !now) {
    if (removed.size > 3) return result('held')
    for (const id of changed) {
      const prior = old[id]
      const next = items[id]
      if (prior?.kind === 'skill') {
        const count = Object.keys(prior.files).length
        const left = next.kind === 'link' ? 0 : Object.keys(next.files).length
        if (count - left > 10 && left * 2 < count) {
          held[id] = { rule: 'many files removed', file: id, hash: hash(next) }
          return result('held')
        }
      }
      if (time - modified[id] < 1800000) waiting.add(id)
    }
    const gap = time - (active.observed ?? 0)
    const missing = gap >= 0 && gap <= 7200000 ? active.missing : {}
    const since = Object.fromEntries([...removed].map((id) => [id, missing?.[id] ?? time]))
    for (const id of removed) if (time - since[id] < 1800000) waiting.add(id)
    if (removed.size || active.missing) {
      active.missing = removed.size ? since : undefined
      active.observed = time
      save()
    }
    for (const id of waiting) retain(id)
  } else if (approve === undefined && active.missing) {
    delete active.missing
    save()
  }
  function links() {
    for (const [id, item] of Object.entries(items)) {
      if (item.kind !== 'link') continue
      if (waiting.has(item.to)) {
        waiting.add(id)
        retain(id)
      } else if (!items[item.to] || held[item.to]) {
        held[id] = { rule: 'target not shared', file: id, hash: hash(item) }
        retain(id)
      }
      const prior = items[id]
      if (prior?.kind === 'link' && !items[prior.to]) retain(prior.to)
    }
  }
  links()
  function unchanged() {
    if (changed.size || removed.size || replacing) return
    if (Object.keys(held).length) return result('held')
    if (waiting.size) return result('waiting')
    if (active.manifest) return result('current')
  }
  const initial = unchanged()
  if (initial) {
    if (now && active.manifest) {
      const fixed = fetched
        ? head
        : await fetchSource(ctx).catch((error) => {
            // Nothing to share also works offline.
            if (!/^Git (fetch|ls-remote) failed/.test(error.message)) throw error
            return undefined
          })
      if (fixed && fixed !== active.commit) {
        ctx.repo.push(fixed)
        ctx.repo.pin('current', fixed)
        active.commit = fixed
        save()
      }
    }
    return initial
  }
  const folder = snapshot(state)
  try {
    for (const id of changed) {
      const item = items[id]
      if (item.kind === 'link') continue
      for (const [name, file] of Object.entries(item.files)) {
        const path = join(folder, id, name)
        mkdirSync(dirname(path), { recursive: true })
        let bytes
        try {
          bytes = (await read(id, [name])).get(name)!
        } catch {
          omitted[id] = 'source changed or unreadable'
          rmSync(join(folder, id), { recursive: true, force: true })
          retain(id)
          break
        }
        writeFileSync(path, bytes, { flag: 'wx' })
        if (manifestHash(readFileSync(path)) !== file.sha256) stop('Snapshot changed')
      }
    }
    links()
    let problems = checks(folder, items, [...changed])
    while (true) {
      const before = changed.size
      for (const [id, problem] of Object.entries(problems)) {
        const digest = hash(items[id])
        if (active.accepted?.[id] === digest) continue
        held[id] = { ...problem, hash: digest }
        if (problem.rule === 'possible secret') {
          active.secrets ??= {}
          active.secrets[id] = held[id]
        }
        retain(id)
      }
      links()
      if (!changed.size || changed.size === before) break
      problems = checks(folder, items, [...changed], false)
    }
    if (Object.values(held).some((problem) => problem.rule === 'possible secret')) save()
    const final = unchanged()
    if (final) return final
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
  return guarded(() => run(options, id))
}

function localSettings(home: string) {
  try {
    const { data } = sourceSettings(home)
    return data ? manifestHash(data) : ''
  } catch {
    return
  }
}

function gone(home: string, id: string) {
  if (id === settingsId) return true
  try {
    const file = destination(home, id)
    try {
      lstatSync(file)
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === 'ENOENT'
    }
  } catch {}
  return false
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

const present = (path: string) => !!lstatSync(path, { throwIfNoEntry: false })
function fingerprint(path: string) {
  if (lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink())
    return { hash: itemHash({ kind: 'link', to: readlinkSync(path) }), extra: false }
  return diskHash(path)
}

function rollback({ active, save }: Context, { home, state }: Folders) {
  const journal = active.undo
  if (!journal) return
  if (!/^\d+-\w+$/.test(journal.backup)) stop('Invalid undo journal')
  const backup = join(state, 'backups', journal.backup)
  removeTemporary(journal.backup)
  const edited = (journal.configs ?? []).filter((c) => !rollbackConfig(c.id, backup, c.before, c.after))
  if (edited.length && journal.settings) {
    // Another program wrote the config since. Put back only the shared values, in the file as it is now.
    const earlier = Buffer.from(journal.settings)
    applySettings(earlier, true, nowMs() + '-undo', () => {})
    const { data } = sourceSettings(home)
    // A setting that only the undone revision had cannot be taken out this way. It must not look like a new edit.
    if (!data?.equals(earlier)) active.localSettings = data ? manifestHash(data) : ''
  }
  for (const { id, before, after } of journal.steps) {
    itemKind(id)
    const path = destination(home, id)
    const saved = join(backup, id)
    const staged = join(backup, '.new', id)
    if (before && !present(saved)) continue
    if (after) {
      if (!present(staged) && present(path)) move(path, staged)
      if (present(staged) && fingerprint(staged).hash !== after) move(staged, path)
    }
    if (before && !present(path)) move(saved, path)
  }
  delete active.undo
  save()
}

async function restore(options: Folders, dropEdits: boolean) {
  const { home, state } = options
  const ctx = context(options)
  const { repo, active, setup } = ctx
  if (!active.pending) rollback(ctx, options)
  const head = await fetchSource(ctx)
  rollback(ctx, options)
  if (!head || !active.manifest) stop('No published setup')
  const previous = active.previous
  if (!previous) stop('No earlier revision')
  const { manifest: current, hash: latest } = await signed(repo, active.commit!, active.publicKey!)
  const { manifest, hash: digest } = await signed(repo, previous.commit, previous.publicKey)
  if (
    latest !== active.hash ||
    digest !== previous.hash ||
    manifest.setup !== setup.setup ||
    current.setup !== setup.setup ||
    manifest.revision !== current.revision - 1
  )
    stop('Unexpected local revision')
  const ids = new Set([...Object.keys(manifest.items), ...Object.keys(current.items)])
  const hasSettings = ids.delete(settingsId)
  const before = new Map([...ids].map((id) => [id, fingerprint(destination(home, id))]))
  const local = scan(home, true, Object.keys(current.items))
  const restoreSettings = hasSettings && hash(local.items[settingsId]) !== hash(manifest.items[settingsId])
  if (hasSettings && local.omitted[settingsId]) stop('Unreadable settings block undo')
  if (
    hasSettings &&
    !dropEdits &&
    hash(local.items[settingsId]) !== hash(current.items[settingsId]) &&
    active.localSettings !== settingsHash(local.items[settingsId])
  )
    throw new SyncError(
      'Unpublished settings edit blocks undo. Run agent-ops sync now or agent-ops sync undo --drop-edits.'
    )
  // Items that were never shared, such as a held skill, are not part of an undo.
  const moves = new Set<string>()
  for (const id of ids) {
    const actual = hash(local.items[id])
    const file = destination(home, id)
    if (!local.items[id] && present(file) && !local.logins[id] && local.omitted[id] !== privateOnly)
      stop('Unreadable item blocks undo')
    if (!dropEdits && (local.logins[id] || actual !== hash(current.items[id])))
      throw new SyncError('Unpublished edit blocks undo. Run agent-ops sync now or agent-ops sync undo --drop-edits.')
    if (local.logins[id] || actual !== hash(manifest.items[id])) {
      if (!dropEdits && before.get(id)?.extra)
        throw new SyncError(
          'Skill has excluded files. Run agent-ops sync undo --drop-edits to back up the whole folder.'
        )
      moves.add(id)
    }
  }
  const folder = snapshot(state)
  try {
    const notes = local.notes()
    const backups = join(state, 'backups')
    mkdirSync(backups, { recursive: true, mode: 0o700 })
    const backup = mkdtempSync(join(backups, nowMs() + '-'))
    const stage = join(backup, '.new')
    const files = new Map<string, { sha256: string; mode: number; id: string }>()
    for (const [id, item] of Object.entries(manifest.items)) {
      if (item.kind === 'link') {
        if (!moves.has(id)) continue
        const path = join(stage, id)
        mkdirSync(dirname(path), { recursive: true })
        symlinkSync(relative(dirname(id), item.to), path)
      } else
        for (const [name, file] of Object.entries(item.files)) files.set('setup/' + join(id, name), { ...file, id })
    }
    await repo.batch(previous.commit, [...files.keys()], (name, data) => {
      const { sha256, mode, id } = files.get(name)!
      if (manifestHash(data) !== sha256) stop('Previous file hash mismatch')
      const file = name.slice('setup/'.length)
      const raw = join(folder, file)
      mkdirSync(dirname(raw), { recursive: true })
      writeFileSync(raw, data, { flag: 'wx' })
      if (!moves.has(id)) return
      const path = join(stage, file)
      mkdirSync(dirname(path), { recursive: true })
      const bytes =
        id === catalogId && before.get(id)?.hash
          ? restoreCatalog(readFileSync(destination(home, id), 'utf8'), data.toString())
          : render(id, data, home, notes)
      writeFileSync(path, bytes, { flag: 'wx', flush: true })
      chmodSync(path, id === catalogId ? 0o600 : mode)
    })
    if (moves.has(catalogId) && !manifest.items[catalogId] && local.items[catalogId]) {
      const path = join(stage, catalogId)
      mkdirSync(dirname(path), { recursive: true })
      const bytes = restoreCatalog(readFileSync(destination(home, catalogId), 'utf8'), '')
      writeFileSync(path, bytes, { flag: 'wx', flush: true, mode: 0o600 })
    }
    const steps = [...moves].map((id) => {
      const path = destination(home, id)
      mkdirSync(dirname(path), { recursive: true })
      mkdirSync(dirname(join(backup, id)), { recursive: true })
      return { id, before: before.get(id)!.hash, after: fingerprint(join(stage, id)).hash }
    })
    active.undo = { backup: basename(backup), steps }
    ctx.save()
    try {
      for (const { id, before, after } of steps) {
        const path = destination(home, id)
        const saved = join(backup, id)
        if (before && (!move(path, saved) || fingerprint(saved).hash !== before)) stop('Edit during undo')
        if (after && !move(join(stage, id), path)) stop('New item appeared during undo')
      }
      if (restoreSettings && manifest.items[settingsId]) {
        const data = readFileSync(join(folder, settingsId))
        active.undo.settings = sourceSettings(home).data?.toString()
        const result = applySettings(data, true, basename(backup), (id, before, after) => {
          active.undo!.configs ??= []
          active.undo!.configs.push({ id, before, after })
          ctx.save()
        })
        if (result.held.length) stop(result.held.join(', '))
      }
      if (hasSettings) {
        // A dropped or unavailable setting stays local after undo.
        const actual = sourceSettings(home)
        const item = manifest.items[settingsId]
        const digest = actual.data ? manifestHash(actual.data) : ''
        if (digest !== settingsHash(item)) active.undo!.localSettings = digest
      }
      await push(ctx, head, options, folder, manifest.items, new Set(Object.keys(manifest.items)))
    } catch (error) {
      if (!active.pending) rollback(ctx, options)
      throw error
    }
    const out: Result = {
      state: 'published',
      revision: current.revision + 1,
      held: {},
      omitted: local.omitted,
      removed: [...moves].filter((id) => !manifest.items[id])
    }
    writeDurable(join(state, 'notice.json'), JSON.stringify(out))
    return { ...out, backup }
  } finally {
    rmSync(folder, { recursive: true, force: true })
  }
}

export function undo(options: Folders, { dropEdits = false } = {}): Promise<Result & { backup: string }> {
  return guarded(() => restore(options, dropEdits))
}
