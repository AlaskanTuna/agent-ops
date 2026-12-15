import { closeSync, fsyncSync, openSync, renameSync, unlinkSync, writeSync } from 'node:fs'

/**
 * Write a small state file so a hard stop (WSL shutdown, power loss) leaves the
 * old content or the new content, never a run of NUL bytes: write a temp file
 * beside it, flush it to disk, then rename it over the target.
 */
export function writeDurable(path: string, text: string, mode = 0o600): void {
  const tmp = `${path}.${process.pid}.tmp`
  const fd = openSync(tmp, 'w', mode)
  try {
    writeSync(fd, text)
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
  try {
    renameSync(tmp, path)
  } catch (err) {
    try {
      unlinkSync(tmp)
    } catch {
      // the rename error is the one that matters
    }
    throw err
  }
}
