import { closeSync, fchmodSync, fsyncSync, openSync, renameSync, rmSync, writeFileSync } from 'node:fs'

/**
 * Write a small state file so a hard stop (WSL shutdown, power loss) leaves the
 * old content or the new content, never a run of NUL bytes: write a temp file
 * beside it, flush it to disk, then rename it over the target.
 */
export function writeDurable(path: string, text: string, mode = 0o600): void {
  const tmp = `${path}.${process.pid}.tmp`
  // A crash can leave this name behind, and process numbers come back.
  rmSync(tmp, { force: true })
  const fd = openSync(tmp, 'wx', mode)
  try {
    writeFileSync(fd, text)
    fchmodSync(fd, mode)
    fsyncSync(fd)
    renameSync(tmp, path)
  } catch (err) {
    rmSync(tmp, { force: true })
    throw err
  } finally {
    closeSync(fd)
  }
}
