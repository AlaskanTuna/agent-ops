import { cpSync, existsSync, readdirSync, realpathSync, rmSync, statSync, mkdirSync } from 'node:fs'
import { basename, join, resolve, sep } from 'node:path'

/** Where attached inputs sit inside a worker's directory. */
export const INPUTS_DIR = '.fanout/inputs'
export const ATTACH_CAP_BYTES = 20 * 1024 * 1024

export interface Attachment {
  /** Absolute path of the original. */
  src: string
  /** Basename inside `.fanout/inputs`. */
  name: string
}

function sizeOf(path: string, cap: number): number {
  const st = statSync(path)
  if (!st.isDirectory()) return st.size
  let total = 0
  for (const e of readdirSync(path)) {
    total += sizeOf(join(path, e), cap)
    if (total > cap) return total
  }
  return total
}

/** Resolve `--attach` paths, or return the refusal text. Nothing is copied. */
export function resolveAttachments(paths: string[]): { attachments: Attachment[] } | { error: string } {
  const attachments: Attachment[] = []
  const names = new Set<string>()
  let total = 0
  for (const p of paths) {
    if (p === '') return { error: '--attach needs a path' }
    const src = resolve(p)
    if (!existsSync(src)) return { error: `attach path does not exist: ${p}` }
    const name = basename(src)
    if (names.has(name)) return { error: `two attachments are named ${name}; rename one` }
    names.add(name)
    try {
      total += sizeOf(src, ATTACH_CAP_BYTES)
    } catch {
      return { error: `cannot read attach path ${p}` }
    }
    if (total > ATTACH_CAP_BYTES) break
    attachments.push({ src, name })
  }
  if (total > ATTACH_CAP_BYTES) {
    const mb = (total / (1024 * 1024)).toFixed(1)
    return { error: `attachments are ${mb} MB; the cap is ${ATTACH_CAP_BYTES / (1024 * 1024)} MB` }
  }
  return { attachments }
}

export function attachedLine(attachments: Attachment[]): string {
  return `Attached inputs (read-only copies): ${attachments.map((a) => `${INPUTS_DIR}/${a.name}`).join(', ')}`
}

/** Copy each attachment under `<cwd>/<inputsDir>/`. Symlinks are followed. */
export function copyAttachments(cwd: string, attachments: Attachment[], inputsDir = INPUTS_DIR): void {
  const dest = join(cwd, inputsDir)
  mkdirSync(dest, { recursive: true })
  for (const a of attachments) cpSync(a.src, join(dest, a.name), { recursive: true, dereference: true })
}

/** Remove one job's copied inputs, and `.fanout` itself when nothing else is in it. */
export function removeAttachments(cwd: string, inputsDir: string): void {
  try {
    rmSync(join(cwd, inputsDir), { recursive: true, force: true })
    const root = join(cwd, '.fanout')
    if (readdirSync(root).length === 0) rmSync(root, { recursive: true, force: true })
  } catch {
    // cleanup is best effort
  }
}

/** Absolute paths in a brief that exist, lie outside `dir`, and are not covered by an attachment. */
export function unattachedPaths(text: string, dir: string, attachments: Attachment[]): string[] {
  const real = (p: string): string => {
    try {
      return realpathSync(p)
    } catch {
      return resolve(p)
    }
  }
  const within = (p: string, root: string): boolean => p === root || p.startsWith(root + sep)
  const dirReal = real(dir)
  const attached = attachments.map((a) => real(a.src))
  const out: string[] = []
  for (const m of text.matchAll(/(?<![\w.:/~-])(\/[\w.@+-]+(?:\/[\w.@+-]+)+)/g)) {
    const p = m[1].replace(/[.,;:]+$/, '')
    if (out.includes(p) || !existsSync(p)) continue
    if (/^\/(dev|proc|sys)(\/|$)/.test(p)) continue
    const r = real(p)
    if (within(r, dirReal) || attached.some((a) => within(r, a))) continue
    out.push(p)
  }
  return out
}
