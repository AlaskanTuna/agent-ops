import { createHash } from 'node:crypto'
import { closeSync, constants, lstatSync, openSync, readdirSync, readlinkSync, readSync, realpathSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { homeDir } from '../paths'
import { itemHash } from './items'
import type { Item, SharedFile } from './types'

export const sha256 = (data: string | Buffer) => createHash('sha256').update(data).digest('hex')
function canonical(path: string): string {
  try {
    return realpathSync(path)
  } catch {
    if (path === '/') return path
    return join(canonical(dirname(path)), path.slice(path.lastIndexOf('/') + 1))
  }
}

export function diskHash(path: string, target?: Item, previous?: Item): { hash: string | null; extra: boolean } {
  const root = lstatSync(path, { throwIfNoEntry: false })
  if (!root) return { hash: null, extra: false }
  if (root.isSymbolicLink()) {
    const link = resolve(realpathSync(dirname(path)), readlinkSync(path))
    let resolved
    try {
      resolved = realpathSync(path)
    } catch {
      resolved = canonical(link)
    }
    for (const item of [target, previous]) {
      if (item?.kind === 'link' && resolved === canonical(join(homeDir(), item.to)))
        return { hash: itemHash(item), extra: false }
    }
    return { hash: itemHash({ kind: 'link', to: relative(realpathSync(homeDir()), resolved) }), extra: false }
  }
  let extra = false
  const files: Record<string, SharedFile> = Object.create(null)
  const buffer = Buffer.allocUnsafe(65536)
  function visit(file: string, name: string) {
    const stat = lstatSync(file)
    if (stat.isDirectory()) {
      for (const child of readdirSync(file)) {
        if (child === '__pycache__' || child.endsWith('.pyc') || child === '.DS_Store') continue
        if (child === '.git' || child === 'node_modules' || child === '.venv') extra = true
        else visit(join(file, child), join(name, child))
      }
    } else if (stat.isFile()) {
      const hash = createHash('sha256')
      const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW)
      try {
        let size
        while ((size = readSync(fd, buffer, 0, buffer.length, null))) hash.update(buffer.subarray(0, size))
      } finally {
        closeSync(fd)
      }
      files[name] = { mode: stat.mode & 0o111 ? 0o755 : 0o644, sha256: hash.digest('hex') }
    } else if (stat.isSymbolicLink()) files[name] = { mode: 0o644, sha256: 'link ' + sha256(readlinkSync(file)) }
    else throw Error()
  }
  visit(path, '')
  const item: Item = root.isFile() ? { kind: 'file', files: { '': files[''] } } : { kind: 'skill', files }
  return { hash: itemHash(item), extra }
}
