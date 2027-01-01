import { join } from 'node:path'
import { checkManifest, manifestHash } from './items'
import { Repo, type Folders } from './repo'
import { checkRevision, readState } from './state'
import { verify } from './trust'
import { SyncError, type Manifest, type ReadFiles, type SharedFile } from './types'

function fail(reason: string): never {
  throw new SyncError(reason + '. Check agent-ops sync on the source, then run agent-ops sync now.')
}

/** `setup` is a proposed one while joining, before anything is saved. */
export async function fetchSetup(folders: Folders, setup = readState('setup')) {
  if (setup?.role !== 'receiver') throw new SyncError('Missing receiver setup. Run agent-ops join <code>.')
  const repo = new Repo({ ...folders, address: setup.address })
  const head = repo.fetch()
  if (!head) fail('Missing remote setup')
  const [bytes, signature] = await repo.blobs(head, ['setup.json', 'setup.json.sig'], 5 * 1024 ** 2)
  verify(setup.publicKey, bytes, signature)
  const unknown: string[] = []
  let manifest: Manifest
  try {
    manifest = checkManifest(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)), unknown)
  } catch {
    fail('Invalid setup manifest')
  }
  const hash = manifestHash(bytes)
  checkRevision(manifest, hash, setup)

  const read: ReadFiles = async (id, names) => {
    const item = manifest.items[id]
    if (!item || item.kind === 'link' || names.some((name) => !Object.hasOwn(item.files, name)))
      fail('Unknown setup file')
    const expected: Record<string, SharedFile> = item.files
    const files = new Map<string, Buffer>()
    let i = 0
    await repo.batch(
      head,
      names.map((name) => join('setup', id, name)),
      (_, data) => {
        const name = names[i++]
        if (manifestHash(data) !== expected[name].sha256) fail('Changed setup file')
        files.set(name, data)
      }
    )
    return files
  }
  const omitted = unknown.map((id) => 'Left out ' + id + '. Update agent-ops on this machine.')
  return { manifest, hash, omitted, read: Object.assign(read, { manifestHash: hash }) }
}
