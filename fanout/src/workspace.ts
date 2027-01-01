import { existsSync, mkdtempSync, mkdirSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { dataDir, runDir } from './paths'
import { rememberRepo } from './repos'
import { type Attachment, INPUTS_DIR, copyAttachments, removeAttachments } from './attach'

export interface Workspace {
  cwd: string
  mode: 'git' | 'plain'
  worktree?: string
  baseSha?: string
  /** Where the attached inputs are, relative to `cwd`. */
  inputsDir: string
  /** Why a Git folder is edited in place, when the user allowed it. */
  inPlace?: string
  /** The repository has submodules, which a worktree leaves empty. */
  submodules?: boolean
  changedFiles(): string[] | 'unknown'
  /** Files the worker wrote that the repository ignores. They never reach the patch. */
  ignoredFiles(): string[]
  finish(job: string): { patch?: string }
  /** Drop a workspace no worker ran in, so the next candidate can use the same name. */
  discard(): void
}

/** A Git folder that could not be copied. Running there would edit the user's own files. */
export class NoSafeCopy extends Error {}

interface GitOpts {
  top: string
  rel: string
  sha: string
  worktree: string
  attached: boolean
}

function git(top: string, args: string[], extraEnv?: Record<string, string>): { code: number; out: string } {
  const p = Bun.spawnSync(['git', '-C', top, ...args], {
    env: { ...process.env, ...extraEnv },
    stdout: 'pipe',
    stderr: 'ignore'
  })
  return { code: p.exitCode, out: p.stdout.toString().trim() }
}

function toplevel(dir: string): string | undefined {
  if (!Bun.which('git')) return
  const p = Bun.spawnSync(['git', '-C', dir, 'rev-parse', '--show-toplevel'], {
    stdout: 'pipe',
    stderr: 'ignore'
  })
  if (p.exitCode !== 0) return undefined
  const top = p.stdout.toString().trim()
  return top || undefined
}

/** Git can refuse a folder it does not trust, which is not the same as no repository. */
function insideGit(dir: string): boolean {
  let start = resolve(dir)
  try {
    start = realpathSync(start)
  } catch {
    // a missing folder keeps the path as given
  }
  for (let d = start; ; d = dirname(d)) {
    if (existsSync(join(d, '.git'))) return true
    if (dirname(d) === d) return false
  }
}

function snapshot(top: string, root: string): string | undefined {
  const indexDir = mkdtempSync(join(tmpdir(), 'fanout-index-'))
  const indexFile = join(indexDir, 'index')
  const gitEnv = {
    GIT_INDEX_FILE: indexFile,
    GIT_AUTHOR_NAME: 'fanout',
    GIT_AUTHOR_EMAIL: 'fanout@localhost',
    GIT_COMMITTER_NAME: 'fanout',
    GIT_COMMITTER_EMAIL: 'fanout@localhost'
  }
  try {
    const head = git(top, ['rev-parse', 'HEAD'])
    const unborn = head.code !== 0
    if (!unborn) {
      const rt = git(top, ['read-tree', 'HEAD'], gitEnv)
      if (rt.code !== 0) return undefined
    }
    if (git(top, ['add', '-A'], gitEnv).code !== 0) return undefined
    const tree = git(top, ['write-tree'], gitEnv)
    if (tree.code !== 0 || !tree.out) return undefined
    const ctArgs = unborn
      ? ['commit-tree', tree.out, '-m', `fanout snapshot ${root}`]
      : ['commit-tree', tree.out, '-p', 'HEAD', '-m', `fanout snapshot ${root}`]
    const ct = git(top, ctArgs, gitEnv)
    if (ct.code !== 0 || !ct.out) return undefined
    if (git(top, ['update-ref', `refs/fanout/${root}`, ct.out]).code !== 0) return undefined
    return ct.out
  } finally {
    try {
      rmSync(indexDir, { recursive: true, force: true })
    } catch {
      // ignore
    }
  }
}

function gitWorkspace(o: GitOpts): Workspace {
  const cwd = o.rel ? join(o.worktree, o.rel) : o.worktree
  // Attached inputs live in <cwd>/.fanout; they are never part of the job's edits.
  const fanoutDir = o.rel ? `${o.rel}/.fanout` : '.fanout'
  try {
    mkdirSync(cwd, { recursive: true })
  } catch {
    // ignore
  }
  return {
    cwd,
    mode: 'git',
    inputsDir: INPUTS_DIR,
    worktree: o.worktree,
    baseSha: o.sha,
    changedFiles(): string[] | 'unknown' {
      const st = git(o.worktree, ['status', '--porcelain=v1'])
      if (st.code !== 0) return 'unknown'
      const files = st.out
        .split('\n')
        .map((l) => l.trim())
        .filter(Boolean)
        .map((l) =>
          l
            .slice(3)
            .trim()
            .replace(/^"(.*)"$/, '$1')
        )
      return o.attached ? files.filter((f) => !isUnder(f, fanoutDir)) : files
    },
    ignoredFiles() {
      // A new worktree holds no ignored file, so each one here came from the worker.
      const st = git(o.worktree, ['status', '--porcelain=v1', '--ignored'])
      const files = st.out.split('\n').filter((l) => l.startsWith('!! '))
      return files.map((l) => l.slice(3)).filter((f) => !isUnder(f, fanoutDir))
    },
    discard() {
      git(o.top, ['worktree', 'remove', '--force', o.worktree])
      rmSync(`${o.worktree}.fanout-repo`, { force: true })
    },
    finish(job: string): { patch?: string } {
      const addArgs = o.attached ? ['add', '-A', '--', '.', `:(exclude)${fanoutDir}`] : ['add', '-A']
      if (git(o.worktree, addArgs).code !== 0) return {}
      const diff = Bun.spawnSync(['git', '-C', o.worktree, 'diff', '--cached', '--binary', o.sha], {
        stdout: 'pipe',
        stderr: 'ignore'
      })
      if (diff.exitCode !== 0) return {}
      try {
        mkdirSync(join(dataDir(), 'patches'), { recursive: true, mode: 0o700 })
        const patchPath = join(dataDir(), 'patches', `${job}.patch`)
        writeFileSync(patchPath, diff.stdout, { mode: 0o600 })
        return { patch: patchPath }
      } catch {
        return {}
      }
    }
  }
}

function isUnder(path: string, dir: string): boolean {
  const p = path.replace(/\/$/, '')
  return p === dir || p.startsWith(`${dir}/`)
}

function walkManifest(dir: string, base: string, out: Map<string, string>, cap: number): boolean {
  let entries: string[]
  try {
    entries = readdirSync(dir)
  } catch {
    return false
  }
  for (const e of entries.sort()) {
    if (e === '.git' || e === 'node_modules') continue
    const full = join(dir, e)
    const rel = base ? `${base}/${e}` : e
    let st
    try {
      st = statSync(full)
    } catch {
      continue
    }
    if (st.isDirectory()) {
      if (walkManifest(full, rel, out, cap)) return true
    } else if (st.isFile()) {
      if (out.size >= cap) return true
      out.set(rel, `${st.size}:${st.mtimeMs}`)
    }
  }
  return false
}

function plainWorkspace(dir: string, job: string, attach: Attachment[]): Workspace {
  // The folder is the user's own, so each job keeps to an inputs folder nobody else can have.
  const inputsDir = `${INPUTS_DIR}-${job}`
  if (attach.length > 0) copyAttachments(dir, attach, inputsDir)
  const before = new Map<string, string>()
  const cappedAtStart = walkManifest(dir, '', before, 5000)
  void cappedAtStart
  return {
    cwd: dir,
    mode: 'plain',
    inputsDir,
    changedFiles(): string[] | 'unknown' {
      const after = new Map<string, string>()
      const capped = walkManifest(dir, '', after, 5000)
      if (capped || before.size >= 5000) return 'unknown'
      const changed: string[] = []
      for (const [k, v] of after) {
        if (before.get(k) !== v) changed.push(k)
      }
      for (const k of before.keys()) {
        if (!after.has(k)) changed.push(k)
      }
      return changed.filter((f) => !f.startsWith(`${INPUTS_DIR}-`))
    },
    ignoredFiles: () => [],
    discard() {
      if (attach.length > 0) removeAttachments(dir, inputsDir)
    },
    finish(_job: string): { patch?: string } {
      if (attach.length > 0) removeAttachments(dir, inputsDir)
      return {}
    }
  }
}

export function openWorkspace(
  dir: string,
  root: string,
  job: string,
  attempt: number,
  attach: Attachment[] = [],
  allowInPlace = false
): Workspace {
  const unsafe = (why: string): Workspace => {
    if (!allowInPlace) throw new NoSafeCopy(why)
    return { ...plainWorkspace(dir, job, attach), inPlace: why }
  }
  const top = toplevel(dir)
  if (!top) return insideGit(dir) ? unsafe('git cannot read this repository') : plainWorkspace(dir, job, attach)
  // Git resolves links itself. A path computed here could lead out of the worktree and back to the real files.
  const prefix = git(dir, ['rev-parse', '--show-prefix'])
  if (prefix.code !== 0) return unsafe('git cannot read this repository')
  const rel = prefix.out.replace(/\/$/, '')
  if (rel && git(top, ['check-ignore', '-q', '--', rel]).code === 0)
    return unsafe('the repository ignores this folder, so its edits would be lost')
  const sha = snapshot(top, root)
  if (!sha) return unsafe('git could not snapshot this repository')
  mkdirSync(join(dataDir(), 'worktrees'), { recursive: true, mode: 0o700 })
  try {
    mkdirSync(runDir(), { recursive: true, mode: 0o700 })
  } catch {
    // ignore
  }
  const worktree = join(dataDir(), 'worktrees', `${job}-a${attempt}`)
  const wt = git(top, ['-c', 'core.hooksPath=/dev/null', 'worktree', 'add', '--detach', worktree, sha])
  if (wt.code !== 0) return unsafe('git could not add a worktree')
  try {
    writeFileSync(`${worktree}.fanout-repo`, top)
  } catch {
    // marker failures never break a run
  }
  rememberRepo(top)
  const ws = gitWorkspace({ top, rel, sha, worktree, attached: attach.length > 0 })
  if (attach.length > 0) copyAttachments(ws.cwd, attach)
  return existsSync(join(top, '.gitmodules')) ? { ...ws, submodules: true } : ws
}
