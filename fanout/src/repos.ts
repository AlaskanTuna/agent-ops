import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { dataDir } from './paths'

// The shared .git folder of every repo fanout has opened a worktree in, one per
// line. Housekeeping needs it because the folder a job was dispatched from may
// be a linked worktree that the user has deleted since.
function reposPath(): string {
  return join(dataDir(), 'learned', 'repos.txt')
}

export function gitCommonDir(top: string): string | undefined {
  if (!existsSync(top)) return undefined
  const p = Bun.spawnSync(['git', '-C', top, 'rev-parse', '--git-common-dir'], { stdout: 'pipe', stderr: 'ignore' })
  const out = p.stdout.toString().trim()
  return p.exitCode === 0 && out !== '' ? resolve(top, out) : undefined
}

/** Registered repos that still exist. */
export function knownRepos(): string[] {
  try {
    const lines = readFileSync(reposPath(), 'utf8').split('\n')
    return [...new Set(lines)].filter((l) => l.startsWith('/') && !l.includes('\0') && existsSync(l))
  } catch {
    return []
  }
}

export function rememberRepo(top: string): void {
  try {
    const dir = gitCommonDir(top)
    if (dir === undefined || knownRepos().includes(dir)) return
    mkdirSync(join(dataDir(), 'learned'), { recursive: true, mode: 0o700 })
    appendFileSync(reposPath(), `${dir}\n`, { mode: 0o600 })
  } catch {
    // the registry never breaks a run
  }
}
