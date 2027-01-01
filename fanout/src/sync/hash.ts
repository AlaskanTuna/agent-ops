import { createHash } from 'node:crypto'
import { closeSync, constants, lstatSync, openSync, readdirSync, readlinkSync, readSync, realpathSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { homeDir } from '../paths'
import type { Item } from './types'

export const sha256 = (data: string | Buffer) => createHash('sha256').update(data).digest('hex')
const line = (name: string, mode: number, hash: string) => `${mode.toString(8)} ${hash} ${name}`
const hashLines = (lines: string[]) => sha256(lines.sort().join('\n'))

export function itemHash(item: Item): string {
  if (item.kind === 'link') return sha256('link ' + item.to)
  return hashLines(Object.entries(item.files).map(([name, f]) => line(name, f.mode, f.sha256)))
}

function canonical(path: string): string {
  try {
    return realpathSync(path)
  } catch {
    if (path === '/') return path
    return join(canonical(dirname(path)), path.slice(path.lastIndexOf('/') + 1))
  }
}

export function diskHash(path: string, target?: Item, previous?: Item): string | null {
  const root = lstatSync(path, { throwIfNoEntry: false })
  if (!root) return null
  if (root.isSymbolicLink()) {
    const link = resolve(realpathSync(dirname(path)), readlinkSync(path))
    let resolved
    try {
      resolved = realpathSync(path)
    } catch {
      resolved = canonical(link)
    }
    for (const item of [target, previous]) {
      if (item?.kind === 'link' && resolved === canonical(join(homeDir(), item.to))) return itemHash(item)
    }
    return sha256('link ' + relative(realpathSync(homeDir()), link))
  }
  const lines: string[] = []
  const buffer = Buffer.allocUnsafe(65536)
  function visit(file: string, name: string) {
    const stat = lstatSync(file)
    if (stat.isDirectory()) {
      for (const child of readdirSync(file)) visit(join(file, child), join(name, child))
    } else if (stat.isFile()) {
      const hash = createHash('sha256')
      const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW)
      try {
        let size
        while ((size = readSync(fd, buffer, 0, buffer.length, null))) hash.update(buffer.subarray(0, size))
      } finally {
        closeSync(fd)
      }
      lines.push(line(name, stat.mode & 0o7777, hash.digest('hex')))
    } else if (stat.isSymbolicLink()) lines.push('link ' + sha256(readlinkSync(file)) + ' ' + name)
    else throw Error()
  }
  visit(path, '')
  return hashLines(lines)
}
