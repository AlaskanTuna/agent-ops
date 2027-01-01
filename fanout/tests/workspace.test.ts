import { test, expect } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { sandbox } from './helpers/sandbox'

const RUN = (sb: ReturnType<typeof sandbox>) => [
  'run',
  '--brief',
  sb.brief('Rename foo in a.txt to bar, nothing else.'),
  '--dir',
  sb.repo,
  '--kind',
  'transcribe'
]

function git(repo: string, args: string[]): string {
  return execFileSync('git', ['-C', repo, ...args], {
    encoding: 'utf8',
    env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1' }
  }).trim()
}

function line(r: { stdout: string }, prefix: string): string {
  const found = r.stdout.split('\n').find((l) => l.startsWith(prefix))
  if (!found) throw new Error(`no ${prefix} line in stdout:\n${r.stdout}`)
  return found.slice(prefix.length)
}

/** A repo with a committed-then-edited file, an untracked file, and an ignored file. */
function dirtyRepo(sb: ReturnType<typeof sandbox>): void {
  writeFileSync(join(sb.repo, 'dirty.txt'), 'v1\n')
  git(sb.repo, ['add', 'dirty.txt'])
  git(sb.repo, ['commit', '-qm', 'add dirty'])
  writeFileSync(join(sb.repo, 'dirty.txt'), 'v1\nuncommitted edit\n')
  writeFileSync(join(sb.repo, 'untracked.txt'), 'untracked\n')
  writeFileSync(join(sb.repo, '.gitignore'), 'ignored.log\n')
  writeFileSync(join(sb.repo, 'ignored.log'), 'ignore me\n')
}

test('worker sees tracked-modified and untracked files, not ignored ones', async () => {
  const sb = sandbox()
  dirtyRepo(sb)
  sb.script({ 'fake/f1-a': ['ok'] })
  const r = await sb.fanout(RUN(sb))
  expect(r.code).toBe(0)
  const patch = readFileSync(line(r, 'PATCH='), 'utf8')
  expect(patch).toContain('+++ b/seen.txt')
  expect(patch).toMatch(/\+dirty\.txt/)
  expect(patch).toMatch(/\+untracked\.txt/)
  expect(patch).not.toMatch(/ignored\.log/)
}, 30000)

test('the caller checkout is untouched', async () => {
  const sb = sandbox()
  dirtyRepo(sb)
  sb.script({ 'fake/f1-a': ['ok'] })
  const before = [
    git(sb.repo, ['status', '--porcelain=v2']),
    git(sb.repo, ['rev-parse', 'HEAD']),
    git(sb.repo, ['stash', 'list'])
  ]
  const r = await sb.fanout(RUN(sb))
  expect(r.code).toBe(0)
  expect([
    git(sb.repo, ['status', '--porcelain=v2']),
    git(sb.repo, ['rev-parse', 'HEAD']),
    git(sb.repo, ['stash', 'list'])
  ]).toEqual(before)
  expect(readFileSync(join(sb.repo, 'dirty.txt'), 'utf8')).toBe('v1\nuncommitted edit\n')
}, 30000)

test('layout', async () => {
  const sb = sandbox()
  dirtyRepo(sb)
  sb.script({ 'fake/f1-a': ['ok'] })
  const r = await sb.fanout(RUN(sb))
  expect(r.code).toBe(0)
  const worktree = line(r, 'WORKTREE=')
  expect(worktree.startsWith(join(sb.home, 'worktrees', ''))).toBe(true)
  expect(worktree.endsWith('-a1')).toBe(true)
  expect(readFileSync(`${worktree}.fanout-repo`, 'utf8')).toBe(sb.repo)
  const patch = readFileSync(line(r, 'PATCH='), 'utf8')
  expect(patch).not.toContain('.fanout-repo')
  const root = sb.ledger().find((e) => e.event === 'job_start')?.root as string
  expect(git(sb.repo, ['for-each-ref', '--format=%(refname)', 'refs/fanout/'])).toBe(`refs/fanout/${root}`)
}, 30000)

test('the patch applies to the original repo', async () => {
  const sb = sandbox()
  dirtyRepo(sb)
  sb.script({ 'fake/f1-a': ['ok'] })
  const r = await sb.fanout(RUN(sb))
  expect(r.code).toBe(0)
  git(sb.repo, ['apply', '--check', line(r, 'PATCH=')])
}, 30000)

test('--dir inside a subfolder', async () => {
  const sb = sandbox()
  mkdirSync(join(sb.repo, 'sub'), { recursive: true })
  writeFileSync(join(sb.repo, 'sub', 'keep.txt'), 'keep\n')
  sb.script({ 'fake/f1-a': ['ok'] })
  const r = await sb.fanout(['run', '--brief', sb.brief(), '--dir', join(sb.repo, 'sub'), '--kind', 'transcribe'])
  expect(r.code).toBe(0)
  const patch = readFileSync(line(r, 'PATCH='), 'utf8')
  expect(patch).toContain('+++ b/sub/seen.txt')
}, 30000)

test('a non-git directory runs in place', async () => {
  const sb = sandbox()
  const plain = join(sb.home, 'plain')
  mkdirSync(plain, { recursive: true })
  writeFileSync(join(plain, 'note.txt'), 'note\n')
  sb.script({ 'fake/f1-a': ['ok'] })
  const r = await sb.fanout(['run', '--brief', sb.brief(), '--dir', plain, '--kind', 'transcribe'])
  expect(r.code).toBe(0)
  expect(existsSync(join(plain, 'out.txt'))).toBe(true)
  expect(r.stdout).not.toContain('WORKTREE=')
  expect(r.stdout).not.toContain('PATCH=')
}, 30000)

test('job_start records the workspace', async () => {
  const sb = sandbox()
  sb.script({ 'fake/f1-a': ['ok'] })
  const r = await sb.fanout(RUN(sb))
  expect(r.code).toBe(0)
  const start = sb.ledger().find((e) => e.event === 'job_start')
  expect(start?.workspace as string).toMatch(/worktrees\/.+-a1$/)
  const root = start?.root as string
  expect(start?.base_sha).toBe(git(sb.repo, ['rev-parse', `refs/fanout/${root}`]))
}, 30000)

test('an unborn repo works', async () => {
  const sb = sandbox()
  const fresh = join(sb.home, 'fresh')
  mkdirSync(fresh, { recursive: true })
  git(fresh, ['init', '-q'])
  writeFileSync(join(fresh, 'first.txt'), 'first\n')
  sb.script({ 'fake/f1-a': ['ok'] })
  const r = await sb.fanout(['run', '--brief', sb.brief(), '--dir', fresh, '--kind', 'transcribe'])
  expect(r.code).toBe(0)
  const patch = readFileSync(line(r, 'PATCH='), 'utf8')
  expect(patch).toContain('+++ b/seen.txt')
  expect(patch).toMatch(/first\.txt/)
}, 30000)

/** Put a git in front of the real one that fails for one subcommand. */
function breakGit(sb: ReturnType<typeof sandbox>, word: string): void {
  const real = Bun.which('git')
  sb.bin('git', `#!/bin/sh\nfor a in "$@"; do [ "$a" = "${word}" ] && exit 128; done\nexec "${real}" "$@"\n`)
}

for (const [what, word] of [
  ['the worktree', 'worktree'],
  ['the snapshot', 'write-tree'],
  ['the repository check', '--show-toplevel']
]) {
  test(`a repo is never edited in place when ${what} fails`, async () => {
    const sb = sandbox()
    sb.script({ 'fake/f1-a': ['ok'] })
    breakGit(sb, word)
    const r = await sb.fanout(RUN(sb))
    expect(r.code).toBe(1)
    expect(r.stdout).toContain('FAILED no safe copy')
    expect(r.stdout).toContain('--in-place')
    expect(existsSync(join(sb.repo, 'out.txt'))).toBe(false)
    expect(sb.ledger().filter((e) => e.event === 'job_start')).toEqual([])
    expect(sb.ledger().filter((e) => e.event === 'chain_end')).toMatchObject([{ outcome: 'no_attempt' }])
  }, 30000)
}

test('--in-place lets a job edit the folder when no copy can be made', async () => {
  const sb = sandbox()
  sb.script({ 'fake/f1-a': ['ok'] })
  breakGit(sb, 'worktree')
  const r = await sb.fanout([...RUN(sb), '--in-place'])
  expect(r.code).toBe(0)
  expect(r.stdout).toContain('NOTE no safe copy')
  expect(existsSync(join(sb.repo, 'out.txt'))).toBe(true)
}, 30000)

test('--in-place still uses a worktree when one can be made', async () => {
  const sb = sandbox()
  sb.script({ 'fake/f1-a': ['ok'] })
  const r = await sb.fanout([...RUN(sb), '--in-place'])
  expect(r.code).toBe(0)
  expect(line(r, 'WORKTREE=')).toContain('-a1')
  expect(existsSync(join(sb.repo, 'out.txt'))).toBe(false)
}, 30000)

test('a linked folder is copied, never edited through the link', async () => {
  const sb = sandbox()
  sb.script({ 'fake/f1-a': ['ok'] })
  mkdirSync(join(sb.repo, 'app'))
  writeFileSync(join(sb.repo, 'app', 'b.txt'), 'b\n')
  const link = join(sb.home, 'deep', 'er', 'link')
  mkdirSync(join(sb.home, 'deep', 'er'), { recursive: true })
  symlinkSync(join(sb.repo, 'app'), link)
  const r = await sb.fanout(['run', '--brief', sb.brief(), '--dir', link, '--kind', 'transcribe'])
  expect(r.code).toBe(0)
  expect(readFileSync(line(r, 'PATCH='), 'utf8')).toContain('+++ b/app/out.txt')
  expect(existsSync(join(sb.repo, 'app', 'out.txt'))).toBe(false)
}, 30000)

test('a folder the repository ignores is refused, because its edits would be lost', async () => {
  const sb = sandbox()
  sb.script({ 'fake/f1-a': ['ok'] })
  writeFileSync(join(sb.repo, '.gitignore'), 'scratch/\n')
  mkdirSync(join(sb.repo, 'scratch'))
  const args = ['run', '--brief', sb.brief(), '--dir', join(sb.repo, 'scratch'), '--kind', 'transcribe']
  const r = await sb.fanout(args)
  expect(r.code).toBe(1)
  expect(r.stdout).toContain('FAILED no safe copy: the repository ignores this folder')
  const again = await sb.fanout([...args, '--in-place'])
  expect(again.code).toBe(0)
  expect(existsSync(join(sb.repo, 'scratch', 'out.txt'))).toBe(true)
}, 30000)

test('a failing checkout hook does not block the copy', async () => {
  const sb = sandbox()
  sb.script({ 'fake/f1-a': ['ok'] })
  writeFileSync(join(sb.repo, '.git', 'hooks', 'post-checkout'), '#!/bin/sh\nexit 1\n', { mode: 0o755 })
  const r = await sb.fanout(RUN(sb))
  expect(r.code).toBe(0)
  expect(line(r, 'WORKTREE=')).toContain('-a1')
}, 30000)

test('a patch keeps bytes that are not UTF-8', async () => {
  const sb = sandbox()
  sb.script({ 'fake/f1-a': ['latin1'] })
  const r = await sb.fanout(RUN(sb))
  expect(r.code).toBe(0)
  git(sb.repo, ['apply', line(r, 'PATCH=')])
  expect([...readFileSync(join(sb.repo, 'latin1.txt'))]).toEqual([0x63, 0x61, 0x66, 0xe9, 0x0a])
}, 30000)

test('a repository with submodules says their files stay out of reach', async () => {
  const sb = sandbox()
  sb.script({ 'fake/f1-a': ['ok'] })
  writeFileSync(join(sb.repo, '.gitmodules'), '[submodule "lib"]\n\tpath = lib\n\turl = ./lib\n')
  const r = await sb.fanout(RUN(sb))
  expect(r.stdout).toContain('NOTE this repository has submodules')
}, 30000)

test('a fallback uses the brief the job started with', async () => {
  const sb = sandbox()
  sb.script({ 'fake/f1-a': ['rate_limited'], 'fake/f1-b': ['ok_save_brief'], 'fake2/f1-c': ['ok_save_brief'] })
  const brief = sb.brief('The original brief.')
  const seen = join(sb.home, 'seen-briefs')
  sb.env.FAKE_OUT = seen
  // The stand-in deletes the caller's file as soon as the first worker starts.
  const real = Bun.which('bun')
  sb.bin('bun', `#!/bin/sh\ncase "$*" in *fake-worker*) rm -f "${brief}";; esac\nexec "${real}" "$@"\n`)
  const r = await sb.fanout(['run', '--brief', brief, '--dir', sb.repo, '--kind', 'transcribe'])
  expect(existsSync(brief)).toBe(false)
  expect(r.code).toBe(0)
  expect(readFileSync(seen, 'utf8')).toContain('The original brief.')
}, 30000)

test('a link into a repository git refuses does not reach the real files', async () => {
  const sb = sandbox()
  sb.script({ 'fake/f1-a': ['ok'] })
  mkdirSync(join(sb.repo, 'app'))
  const link = join(sb.home, 'link')
  symlinkSync(join(sb.repo, 'app'), link)
  breakGit(sb, '--show-toplevel')
  const r = await sb.fanout(['run', '--brief', sb.brief(), '--dir', link, '--kind', 'transcribe'])
  expect(r.code).toBe(1)
  expect(r.stdout).toContain('FAILED no safe copy')
  expect(existsSync(join(sb.repo, 'app', 'out.txt'))).toBe(false)
}, 30000)

test('a job whose files are all ignored says so', async () => {
  const sb = sandbox()
  sb.script({ 'fake/f1-a': ['ok'] })
  writeFileSync(join(sb.repo, '.gitignore'), 'out.txt\nseen.txt\n')
  const r = await sb.fanout([...RUN(sb), '--no-nudge'])
  expect(r.stdout).toContain('outcome=no_effect')
  expect(r.stdout).toContain('NOTE the repository ignores what the worker wrote, so no patch has it: out.txt, seen.txt')
}, 30000)
