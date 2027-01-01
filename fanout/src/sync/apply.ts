import { dlopen, read as memory } from 'bun:ffi'
import { constants } from 'node:os'
import {
  closeSync,
  fchmodSync,
  fsyncSync,
  lstatSync,
  openSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  rmSync,
  rmdirSync,
  statfsSync,
  symlinkSync,
  unlinkSync,
  writeFileSync
} from 'node:fs'
import { dirname, join } from 'node:path'
import { homeDir } from '../paths'
import { checkManifest, itemHash, itemKind } from './items'
import { diskHash, sha256 } from './hash'
import { settingsId, applySettings } from './settings'
import { render } from './render'
import {
  backups,
  insideHome,
  checkParent,
  checkRevision,
  ensureDir,
  flush,
  locked,
  markPersonal,
  pruneBackups,
  readState,
  recordSeen,
  stateDir,
  writeState,
  type Active,
  type Journal,
  type Step
} from './state'
import { SyncError, type Item, type Manifest, type Mode, type ReadFiles } from './types'

export type Allowed = (id: string, kind: Item['kind']) => boolean
export type Choices = Record<string, 'take' | 'keep'>
export interface Preview {
  id: string
  state: 'equal' | 'write' | 'held' | 'remove' | 'forget' | 'waiting'
  differences?: string[]
  reason?: string
  local?: string
  incoming?: string
}
export interface Result {
  applied: string[]
  held: { id: string; reason: string }[]
  skipped?: string[]
  waiting: string[]
}

const MB = 1024 ** 2
const stat = (path: string) => lstatSync(path, { throwIfNoEntry: false })
const target = (id: string) => join(homeDir(), id)
const failure = (why: string) => new SyncError(why + '. Check the files and retry agent-ops sync now.')

async function safe<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work()
  } catch (e) {
    if (e instanceof SyncError) throw e
    const code = (e as NodeJS.ErrnoException)?.code
    if (code === 'ENOSPC') throw failure('Out of disk space')
    if (code === 'EACCES' || code === 'EROFS') throw failure('Permission denied in a sync folder')
    throw failure('Cannot access sync files')
  }
}

function notes() {
  const path = target('.config/agent-ops/local.md')
  if (!checkParent(path, true)) return Buffer.alloc(0)
  const s = stat(path)
  if (!s) return Buffer.alloc(0)
  if (!s.isFile() || s.size > 20 * MB) throw failure('Cannot read local.md')
  return readFileSync(path)
}

function save(path: string, data: Buffer, mode: number) {
  ensureDir(dirname(path))
  const fd = openSync(path, 'wx', 0o600)
  try {
    writeFileSync(fd, data)
    fchmodSync(fd, mode)
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
  flush(dirname(path))
}

function backup(from: string, to: string) {
  const s = lstatSync(from)
  if (s.isDirectory()) {
    ensureDir(to)
    for (const name of readdirSync(from)) backup(join(from, name), join(to, name))
  } else if (s.isSymbolicLink()) {
    ensureDir(dirname(to))
    symlinkSync(readlinkSync(from), to)
    flush(dirname(to))
  } else if (s.isFile()) save(to, readFileSync(from), s.mode & 0o777)
  else throw failure('Unsupported local file')
}

// Linux RENAME_NOREPLACE closes the gap between checking a name and installing it.
const libc = dlopen('libc.so.6', {
  renameat2: { args: ['i32', 'cstring', 'i32', 'cstring', 'u32'], returns: 'i32' },
  __errno_location: { args: [], returns: 'ptr' }
})
export function move(from: string, to: string, crossDevice?: () => boolean) {
  const errno = crossDevice && libc.symbols.__errno_location()
  if (libc.symbols.renameat2(-100, Buffer.from(from + '\0'), -100, Buffer.from(to + '\0'), 1) !== 0) {
    if (crossDevice && errno && memory.i32(errno) === constants.errno.EXDEV) return crossDevice()
    if (stat(to)) return false
    throw failure('Cannot move sync item')
  }
  flush(dirname(to))
  if (dirname(from) !== dirname(to)) flush(dirname(from))
  return true
}

// Include private files and raw link text, which the shared item hash ignores.
function backupHash(path: string): string {
  const entry = lstatSync(path)
  if (entry.isSymbolicLink()) return 'link ' + readlinkSync(path)
  if (entry.isFile()) return (entry.mode & 0o777) + ' ' + sha256(readFileSync(path))
  if (!entry.isDirectory()) throw failure('Unsupported local file')
  const children = readdirSync(path)
    .sort()
    .map((name) => [name, backupHash(join(path, name))])
  return sha256(JSON.stringify(children))
}

// A kill can leave only some children to remove. Recheck each remaining file.
function removeCopied(old: string, saved: string) {
  if (lstatSync(old).isDirectory() && lstatSync(saved).isDirectory()) {
    for (const name of readdirSync(old)) removeCopied(join(old, name), join(saved, name))
    rmdirSync(old)
  } else {
    if (backupHash(old) !== backupHash(saved)) throw failure('Backup hash mismatch')
    unlinkSync(old)
  }
  flush(dirname(old))
}

function saveOld(old: string, saved: string) {
  const partial = join(dirname(saved), '.copy-' + sha256(saved))
  if (stat(partial)) rmSync(partial, { recursive: true })
  if (!stat(saved)) {
    const moved = move(old, saved, () => {
      backup(old, partial)
      if (backupHash(partial) !== backupHash(old)) throw failure('Backup hash mismatch')
      return move(partial, saved)
    })
    if (!moved) throw failure('Cannot save old sync item')
  }
  if (stat(old)) removeCopied(old, saved)
}

function paths({ transaction }: Active, id: string) {
  const file = target(id)
  checkParent(file)
  const tag = transaction + '-' + sha256(id).slice(0, 16)
  const beside = (side: string) => join(dirname(file), '.agent-ops-' + side + '-' + tag)
  return { file, stage: beside('new'), old: beside('old'), copy: join(stateDir(), 'backups', transaction, id) }
}

async function contents(
  id: string,
  item: Exclude<Item, { kind: 'link' }>,
  read: ReadFiles,
  local: Buffer,
  visit: (name: string, data: Buffer, mode: Mode) => void
) {
  let files
  try {
    files = await read(id, Object.keys(item.files))
  } catch (error) {
    if (error instanceof SyncError) throw error
    throw failure('Cannot read sync item')
  }
  for (const [name, info] of Object.entries(item.files)) {
    const data = files.get(name)
    if (!Buffer.isBuffer(data) || data.length > 20 * MB || sha256(data) !== info.sha256)
      throw failure('Missing, oversized or changed sync file')
    visit(name, item.kind === 'file' ? render(id, data, homeDir(), local) : data, info.mode)
  }
}

async function inspect(
  m: Manifest,
  read: ReadFiles,
  allowed: Allowed,
  choices: Choices,
  texts: boolean,
  preview: boolean,
  only?: string
) {
  checkManifest(m)
  const previous = readState('active')
  const local = notes()
  const ids = new Set(
    only
      ? [only]
      : [
          ...Object.keys(m.items),
          ...Object.keys(previous?.manifest.items ?? {}),
          ...Object.keys(previous?.last ?? {}),
          ...(previous?.deferred ?? [])
        ]
  )
  const rows: Preview[] = []
  const steps: Step[] = []
  const last = { ...previous?.last }
  const owned = new Set(previous?.owned)
  let size = 0
  for (const id of ids) {
    const item = m.items[id]
    const prior = previous?.manifest.items[id]
    if (!allowed(id, item?.kind ?? prior?.kind ?? itemKind(id))) throw failure('Disallowed sync path')
    const file = target(id)
    if (!item && (owned.delete(id) || previous?.kept.includes(id))) {
      rows.push({ id, state: 'forget' })
      delete last[id]
      continue
    }
    if (!checkParent(file, true) || (item?.kind === 'link' && !checkParent(target(item.to), true))) {
      if (item || last[id]) rows.push({ id, state: 'held', reason: 'Parent folder is a link or not a directory' })
      continue
    }
    const { hash: before, extra } = diskHash(file, item, prior)
    const take = choices[id] === 'take'
    let after: string | null = null
    const row: Preview = { id, state: 'held' }
    if (item) {
      after = itemHash(item)
      if (item.kind === 'link') {
        if (!safeLink(m, item, allowed)) {
          rows.push({ id, state: 'held', reason: 'Link leads outside home or cannot be resolved' })
          continue
        }
      } else if (item.kind === 'file' || before !== after)
        await contents(id, item, read, local, (name, data, mode) => {
          size += data.length
          if (size > 400 * MB) throw failure('Setup exceeds 400 MB')
          if (item.kind === 'file') {
            after = itemHash({ kind: 'file', files: { '': { mode, sha256: sha256(data) } } })
            if (id === settingsId && preview) {
              const plan = applySettings(data, false)
              row.differences = plan.differences
              if (plan.held.length) row.reason = plan.held.join(', ')
            } else if (texts && id !== settingsId) {
              row.incoming = data.toString()
              if (stat(file)?.isFile()) row.local = readFileSync(file, 'utf8')
            }
          }
        })
      if (choices[id] === 'keep' || (!choices[id] && previous?.kept.includes(id))) row.state = 'waiting'
      else if (before === after) {
        row.state = 'equal'
        if (!previous) owned.add(id)
      } else if (take || before === last[id] || (before === null && !last[id] && !previous?.held.includes(id)))
        row.state = 'write'
      if (row.reason) row.state = 'held'
      if (extra && !take && row.state === 'write') row.state = 'held'
      if (row.state === 'equal' || row.state === 'write') last[id] = after
    } else {
      if (!before || (!take && before !== last[id])) row.state = 'forget'
      else if (take || !extra) row.state = 'remove'
      if (row.state !== 'held') delete last[id]
    }
    if (row.state === 'held')
      row.reason ??= extra ? 'Skill contains excluded files' : before ? 'Local version differs' : 'Deleted locally'
    if (row.state === 'write' || row.state === 'remove')
      steps.push({ id, before, after, ...(extra && { whole: true }) })
    rows.push(row)
  }
  return { rows, steps, last, owned: [...owned], local, size, previous }
}

async function stageItem(active: Active, id: string, read: ReadFiles, local: Buffer) {
  const { stage } = paths(active, id)
  const item = active.manifest.items[id]
  if (!item) return
  ensureDir(dirname(stage))
  if (item.kind === 'link') {
    symlinkSync(target(item.to), stage)
    flush(dirname(stage))
  } else {
    await contents(id, item, read, local, (name, data, mode) => {
      const file = join(stage, name)
      checkParent(file)
      save(file, data, mode)
    })
  }
}

function safeLink(manifest: Manifest, item: Extract<Item, { kind: 'link' }>, allowed: Allowed) {
  if (!allowed(item.to, manifest.items[item.to].kind)) throw failure('Disallowed link target')
  const path = target(item.to)
  return checkParent(path, true) && (!stat(path)?.isSymbolicLink() || insideHome(path))
}

function settle(active: Active, { id, before, after, whole }: Step, allowed: Allowed, previous?: Active): boolean {
  const { file, old, stage } = paths(active, id)
  const item = active.manifest.items[id]
  if (item?.kind === 'link' && !safeLink(active.manifest, item, allowed)) {
    if (before !== null && stat(old) && !stat(file)) move(old, file)
    return false
  }
  const prior = previous?.manifest.items[id]
  const now = diskHash(file, item, prior).hash
  if (now === after && (!stat(old) || after !== null)) return true
  const staged = diskHash(stage, item)
  const ready = after === null || (staged.hash === after && !staged.extra)
  if (before === null) {
    if (!ready || stat(file)) return false
    // An empty old directory records absence. A consumed stage then means a local deletion.
    ensureDir(old)
    return move(stage, file)
  }
  if (!stat(old) && (!ready || now !== before || !move(file, old))) return false
  if (stat(file)) return false
  if (!ready && !stat(stage)) return false
  try {
    const moved = diskHash(old, item, prior)
    if (ready && moved.hash === before && (!moved.extra || whole)) return after === null || move(stage, file)
  } catch (error) {
    move(old, file)
    throw error
  }
  move(old, file)
  return false
}

function commit(journal: Journal, previous: Active | undefined, applied: string[]) {
  let settings
  const { active, steps } = journal
  if (previous?.transaction !== active.transaction) {
    for (const { id, before, after } of steps) {
      if (applied.includes(id) || after === null) continue
      const last = previous?.last[id]
      if (last) active.last[id] = last
      else delete active.last[id]
      const { file, old } = paths(active, id)
      if (before !== null || last || stat(file) || stat(old)) active.held.push(id)
    }
    const incomplete = steps.some((step) => step.id === settingsId && step.after && !applied.includes(settingsId))
    if (journal.settings && !incomplete) {
      const item = active.manifest.items[settingsId]
      const path = target(settingsId)
      checkParent(path)
      const data = item && stat(path)?.isFile() ? readFileSync(path) : undefined
      if (item && (item.kind !== 'file' || !data || sha256(data) !== item.files[''].sha256))
        active.held.push(settingsId)
      else {
        settings = applySettings(data, journal.settings === 'take', active.transaction)
        if (settings.held.length) active.held.push(settingsId)
        if (settings.changed && !applied.includes(settingsId)) applied.push(settingsId)
      }
    }
    writeState('active', active)
  }
  if (journal.hash) {
    const { setup, key, revision } = active.manifest
    recordSeen(setup, key, revision, journal.hash)
  }
  for (const { id, before, whole } of steps) {
    const { stage, old, copy } = paths(active, id)
    if (before === null && stat(old)) {
      rmdirSync(old)
      flush(dirname(old))
    } else if (stat(old)) {
      // Keep the original inode too. An editor may still have it open.
      const saved = whole ? copy : join(dirname(copy), '.moved-' + sha256(id))
      checkParent(saved)
      saveOld(old, saved)
    }
    if (stat(stage)) {
      rmSync(stage, { recursive: true })
      flush(dirname(stage))
    }
  }
  unlinkSync(join(stateDir(), 'journal.json'))
  flush(stateDir())
  pruneBackups()
  return settings
}

const missingReader: ReadFiles = async () => {
  throw failure('Missing sync repository reader')
}

export function receiver(allowed: Allowed, readHeld?: ReadFiles) {
  function resume() {
    const journal = readState('journal')
    if (!journal) return
    const previous = readState('active')
    const { active, steps } = journal
    if (journal.settings && !allowed(settingsId, 'file')) throw failure('Unsafe recovery path')
    for (const { id } of steps) {
      const item = active.manifest.items[id] ?? previous?.manifest.items[id]
      if (item ? !allowed(id, item.kind) : !(['file', 'skill', 'link'] as const).some((k) => allowed(id, k)))
        throw failure('Unsafe recovery path')
    }
    const applied =
      previous?.transaction === active.transaction
        ? []
        : steps.filter((s) => settle(active, s, allowed, previous)).map((s) => s.id)
    commit(journal, previous, applied)
  }

  async function run(
    m: Manifest,
    read: ReadFiles & { manifestHash?: string },
    choices: Choices = {},
    only?: string
  ): Promise<Result> {
    const hash = read.manifestHash
    if (hash) checkRevision(m, hash, readState('setup'))
    const { rows, steps, last, owned, local, size, previous } = await inspect(
      m,
      read,
      allowed,
      choices,
      false,
      false,
      only
    )
    const disk = statfsSync(stateDir())
    if (disk.bavail * disk.bsize < 2 * size + 32 * MB) throw failure('Insufficient free space')
    const transaction = String(
      Math.max(Date.now(), Number(backups()[0] ?? 0) + 1, Number(previous?.transaction ?? 0) + 1)
    )
    const held = previous?.held.filter((id) => only && id !== only) ?? []
    const kept = previous?.kept.filter((id) => only && id !== only) ?? []
    for (const row of rows) {
      if (row.state === 'held') held.push(row.id)
      if (row.state === 'waiting') kept.push(row.id)
    }
    const originals = new Set(previous?.originals ?? previous?.owned ?? owned)
    const personal = steps
      .filter(
        ({ id, whole, before }) => before !== null && (whole || before !== previous?.last[id] || originals.has(id))
      )
      .map(({ id }) => id)
    for (const { id } of steps) originals.delete(id)
    const active: Active = {
      transaction,
      manifest: m,
      last,
      held,
      kept,
      owned,
      originals: owned.filter((id) => originals.has(id))
    }
    // A take advances the verified manifest, but other removals wait for a full receive.
    if (only && previous) {
      const pending = [...Object.keys(previous.manifest.items), ...(previous.deferred ?? [])]
      active.deferred = pending.filter((id) => id !== only && !m.items[id])
    }
    for (const { id, before, whole } of steps) {
      const { file, stage, old, copy } = paths(active, id)
      if (stat(stage) || stat(old)) throw failure('Occupied staging path')
      checkParent(copy)
      if (whole) ensureDir(dirname(copy))
      else if (before !== null) backup(file, copy)
    }
    if (personal.length) markPersonal(transaction, personal)
    const journal: Journal = { active, steps, ...(hash && { hash }) }
    const settingsRow = rows.find((row) => row.id === settingsId)
    if (settingsRow && settingsRow.state !== 'held' && settingsRow.state !== 'waiting')
      journal.settings = choices[settingsId] === 'take' ? 'take' : 'apply'
    writeState('journal', journal)
    const applied: string[] = []
    for (const step of steps) {
      await stageItem(active, step.id, read, local)
      if (settle(active, step, allowed, previous)) applied.push(step.id)
    }
    const settings = commit(journal, previous, applied)
    const reasons = new Map(rows.map((row) => [row.id, row.reason]))
    if (settings?.held.length) reasons.set(settingsId, settings.held.join(', '))
    return {
      ...(settings?.skipped.length && { skipped: settings.skipped }),
      applied,
      held: held.map((id) => ({
        id,
        reason: reasons.get(id) ?? (only ? 'Local version differs' : 'Local version changed during sync')
      })),
      waiting: kept
    }
  }

  const exclusive = <T>(work: () => Promise<T> | T) =>
    safe(() =>
      locked(() => {
        resume()
        return work()
      })
    )
  function pending(id: string, deleted = false) {
    const active = readState('active')
    if (active && (active.held.includes(id) || active.kept.includes(id))) return active
    if (deleted && active && Object.hasOwn(active.last, id) && checkParent(target(id), true) && !stat(target(id)))
      return active
    throw failure('Item is not held')
  }

  return {
    update: <T>(work: (apply: typeof run) => Promise<T>, take?: string) =>
      exclusive(() => {
        if (take !== undefined) pending(take, true)
        return work((manifest, read, choices) => run(manifest, read, choices, take))
      }),
    preview: (manifest: Manifest, readFiles: ReadFiles, texts = false) =>
      // Before a first join there is nothing to recover, and a preview leaves no trace.
      (stat(stateDir()) ? exclusive : safe)(
        async () => (await inspect(manifest, readFiles, allowed, {}, texts, true)).rows
      ),
    apply: (manifest: Manifest, readFiles: ReadFiles, choices: Choices = {}) =>
      exclusive(() => run(manifest, readFiles, choices)),
    recover: () => exclusive(() => {}),
    take: (id: string, read = readHeld) =>
      exclusive(() => {
        const { manifest } = pending(id, true)
        return run(manifest, read ?? missingReader, { [id]: 'take' }, id)
      }),
    keep: (id: string) =>
      exclusive(() => {
        const active = pending(id)
        active.held = active.held.filter((x) => x !== id)
        if (!active.kept.includes(id)) active.kept.push(id)
        writeState('active', active)
      })
  }
}
