import { dlopen } from 'bun:ffi'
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
import { diskHash, itemHash, sha256 } from './hash'
import { render } from './render'
import {
  backups,
  checkInside,
  checkManifest,
  checkParent,
  ensureDir,
  flush,
  locked,
  pruneBackups,
  readState,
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
  local?: string
  incoming?: string
}
export interface Result {
  applied: string[]
  held: string[]
  waiting: string[]
}

const MB = 1024 ** 2
const stat = (path: string) => lstatSync(path, { throwIfNoEntry: false })
const target = (id: string) => join(homeDir(), id)
const failure = (why: string) => new SyncError(why + '. Check the files and retry fanout sync now.')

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
  checkParent(path)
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
const libc = dlopen('libc.so.6', { renameat2: { args: ['i32', 'cstring', 'i32', 'cstring', 'u32'], returns: 'i32' } })
function move(from: string, to: string) {
  if (libc.symbols.renameat2(-100, Buffer.from(from + '\0'), -100, Buffer.from(to + '\0'), 1) !== 0) {
    if (stat(to)) return false
    throw failure('Cannot move sync item')
  }
  flush(dirname(to))
  if (dirname(from) !== dirname(to)) flush(dirname(from))
  return true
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
  for (const [name, info] of Object.entries(item.files)) {
    let data
    try {
      data = (await read(id, [name])).get(name)
    } catch {}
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
  only?: string
) {
  checkManifest(m)
  const previous = readState('active')
  const local = notes()
  const ids = new Set(only ? [only] : [...Object.keys(m.items), ...Object.keys(previous?.manifest.items ?? {})])
  const rows: Preview[] = []
  const steps: Step[] = []
  const last = { ...previous?.last }
  let size = 0
  for (const id of ids) {
    const item = m.items[id]
    const prior = previous?.manifest.items[id]
    if (!allowed(id, (item ?? prior!).kind)) throw failure('Disallowed sync path')
    const file = target(id)
    if (!checkParent(file, true)) {
      rows.push({ id, state: item ? 'held' : 'forget' })
      if (!item) delete last[id]
      continue
    }
    const before = diskHash(file, item, prior)
    let after: string | null = null
    const row: Preview = { id, state: 'held' }
    if (item) {
      after = itemHash(item)
      if (item.kind === 'link') checkLink(m, item, allowed)
      else
        await contents(id, item, read, local, (name, data, mode) => {
          size += data.length
          if (size > 400 * MB) throw failure('Setup exceeds 400 MB')
          if (item.kind === 'file') {
            after = itemHash({ kind: 'file', files: { '': { mode, sha256: sha256(data) } } })
            if (texts) {
              row.incoming = data.toString()
              if (stat(file)?.isFile()) row.local = readFileSync(file, 'utf8')
            }
          }
        })
      if (choices[id] === 'keep' || (!choices[id] && previous?.kept.includes(id))) row.state = 'waiting'
      else if (before === after) row.state = 'equal'
      else if (
        choices[id] === 'take' ||
        before === last[id] ||
        (before === null && !last[id] && !previous?.held.includes(id))
      )
        row.state = 'write'
      if (row.state === 'equal' || row.state === 'write') last[id] = after
    } else {
      row.state = before && before === last[id] && !previous?.kept.includes(id) ? 'remove' : 'forget'
      delete last[id]
    }
    if (row.state === 'write' || row.state === 'remove') steps.push({ id, before, after })
    rows.push(row)
  }
  return { rows, steps, last, local, size, previous }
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

function checkLink(manifest: Manifest, item: Extract<Item, { kind: 'link' }>, allowed: Allowed) {
  if (!allowed(item.to, manifest.items[item.to].kind)) throw failure('Disallowed link target')
  const path = target(item.to)
  checkParent(path)
  if (stat(path)?.isSymbolicLink()) checkInside(path)
}

function settle(active: Active, { id, before, after }: Step, allowed: Allowed, previous?: Active): boolean {
  const { file, old, stage } = paths(active, id)
  const item = active.manifest.items[id]
  if (item?.kind === 'link') checkLink(active.manifest, item, allowed)
  const prior = previous?.manifest.items[id]
  const now = () => diskHash(file, item, prior)
  if (now() === after && (!stat(old) || after !== null)) return true
  const ready = after === null || diskHash(stage, item) === after
  if (before === null) {
    if (!ready || stat(file)) return false
    // An empty old directory records absence. A consumed stage then means a local deletion.
    ensureDir(old)
    return move(stage, file)
  }
  if (ready && !stat(old) && now() === before) move(file, old)
  if (stat(file)) return now() === after
  if (stat(old) && (!ready || diskHash(old, item, prior) !== before)) {
    if (stat(stage) || ready) move(old, file)
    return false
  }
  if (!ready || !stat(old)) return false
  return after === null || move(stage, file)
}

function commit(journal: Journal, previous: Active | undefined, applied: string[]) {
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
    writeState('active', active)
  }
  for (const { id, before } of steps) {
    const { stage, old, copy } = paths(active, id)
    if (before === null && stat(old)) {
      rmdirSync(old)
      flush(dirname(old))
    } else if (stat(old)) {
      // Keep the original inode too. An editor may still have it open.
      const saved = join(dirname(copy), '.moved-' + sha256(id))
      checkParent(saved)
      if (!move(old, saved)) throw failure('Cannot save old sync item')
    }
    if (stat(stage)) {
      rmSync(stage, { recursive: true })
      flush(dirname(stage))
    }
  }
  unlinkSync(join(stateDir(), 'journal.json'))
  flush(stateDir())
  pruneBackups()
}

export function receiver(allowed: Allowed, readHeld?: ReadFiles) {
  function resume() {
    const journal = readState('journal')
    if (!journal) return
    const previous = readState('active')
    const { active, steps } = journal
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

  async function run(m: Manifest, read: ReadFiles, choices: Choices, only?: string): Promise<Result> {
    const { rows, steps, last, local, size, previous } = await inspect(m, read, allowed, choices, false, only)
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
    const active: Active = { transaction, manifest: m, last, held, kept }
    for (const { id, before } of steps) {
      const { file, stage, old, copy } = paths(active, id)
      if (stat(stage) || stat(old)) throw failure('Occupied staging path')
      if (before !== null) backup(file, copy)
    }
    writeState('journal', { active, steps })
    const applied: string[] = []
    for (const step of steps) {
      await stageItem(active, step.id, read, local)
      if (settle(active, step, allowed, previous)) applied.push(step.id)
    }
    commit({ active, steps }, previous, applied)
    return { applied, held, waiting: kept }
  }

  const exclusive = <T>(work: () => Promise<T> | T) =>
    safe(() =>
      locked(() => {
        resume()
        return work()
      })
    )
  function pending(id: string) {
    const active = readState('active')
    if (!active || !(active.held.includes(id) || active.kept.includes(id))) throw failure('Item is not held')
    return active
  }

  return {
    preview: (manifest: Manifest, readFiles: ReadFiles, texts = false) =>
      safe(async () => (await inspect(manifest, readFiles, allowed, {}, texts)).rows),
    apply: (manifest: Manifest, readFiles: ReadFiles, choices: Choices = {}) =>
      exclusive(() => run(manifest, readFiles, choices)),
    recover: () => exclusive(() => {}),
    take: (id: string, read = readHeld) =>
      exclusive(() => {
        const { manifest } = pending(id)
        if (!read) throw failure('Missing sync repository reader')
        return run(manifest, read, { [id]: 'take' }, id)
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
