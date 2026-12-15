import { test, expect } from 'bun:test'
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { sandbox } from './helpers/sandbox'
import { ulidMs, newId } from '../src/ulid'

// A hard WSL stop left leases and briefs at full length but filled with NUL
// bytes, and refs in repos whose dispatch folder was deleted (Dec 2026).

type Sb = ReturnType<typeof sandbox>
const OLD = '01JZZZZZZZZZZZZZZZZZZZZZZZ' // an id from mid-2025
const DAY_MS = 24 * 3600 * 1000

function git(sb: Sb, args: string[]): string {
  const p = Bun.spawnSync(['git', '-C', sb.repo, ...args], { stdout: 'pipe', stderr: 'ignore' })
  return p.stdout.toString().trim()
}

function leaseFile(sb: Sb, root: string, body: string, ageMs: number): string {
  mkdirSync(join(sb.home, 'run'), { recursive: true })
  const path = join(sb.home, 'run', `${root}.lease`)
  writeFileSync(path, body)
  const t = new Date(Date.now() - ageMs)
  utimesSync(path, t, t)
  return path
}

async function housekeep(sb: Sb): Promise<string> {
  const r = await sb.fanout(['upkeep', '--only', 'housekeeping'])
  expect(r.code).toBe(0)
  const steps = sb.ledger().filter((e) => e.event === 'upkeep' && e.step === 'housekeeping')
  return String(steps[steps.length - 1].detail)
}

function register(sb: Sb): void {
  mkdirSync(join(sb.home, 'learned'), { recursive: true })
  writeFileSync(join(sb.home, 'learned', 'repos.txt'), `${join(sb.repo, '.git')}\n`)
}

test('a lease full of NUL bytes is reaped once no live chain can own it', async () => {
  const sb = sandbox()
  const dead = leaseFile(sb, OLD, '\0'.repeat(262), 10 * 60 * 1000)
  const fresh = leaseFile(sb, '01JZZZZZZZZZZZZZZZZZZZZZZY', '\0'.repeat(262), 0)
  expect(await housekeep(sb)).toContain('reaped 1 leases')
  expect(existsSync(dead)).toBe(false)
  // a lease written seconds ago may be mid-write by a live chain
  expect(existsSync(fresh)).toBe(true)
}, 30000)

test('a brief holding NUL bytes is refused before anything starts', async () => {
  const sb = sandbox()
  const brief = sb.brief('\0\0\0\0\0\0')
  const r = await sb.fanout(['run', '--brief', brief, '--dir', sb.repo, '--kind', 'transcribe'])
  expect(r.code).not.toBe(0)
  expect(r.stdout + r.stderr).toContain('holds NUL bytes')
  expect(sb.ledger().filter((e) => e.event === 'job_start' || e.event === 'incident')).toEqual([])
}, 30000)

test('refs of finished chains go even when their dispatch folder is gone; young, leased and foreign refs stay', async () => {
  const sb = sandbox()
  register(sb)
  const head = git(sb, ['rev-parse', 'HEAD'])
  const young = newId()
  const leased = '01JZZZZZZZZZZZZZZZZZZZZZZX'
  for (const name of [OLD, young, leased, 'not-a-job-id']) git(sb, ['update-ref', `refs/fanout/${name}`, head])
  leaseFile(sb, leased, JSON.stringify({ root: leased, pid: process.pid, startTicks: 0, pgid: 0, workerTicks: 0 }), 0)
  expect(await housekeep(sb)).toContain('swept 1 refs')
  const left = git(sb, ['for-each-ref', '--format=%(refname)', 'refs/fanout']).split('\n').sort()
  expect(left).toEqual([`refs/fanout/${leased}`, `refs/fanout/${young}`, 'refs/fanout/not-a-job-id'].sort())
}, 30000)

test('a ref that points at a missing object is removed, so git fetch works again', async () => {
  const sb = sandbox()
  register(sb)
  const dir = join(sb.repo, '.git', 'refs', 'fanout')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, OLD), '\0'.repeat(41))
  expect(await housekeep(sb)).toContain('swept 1 refs')
  expect(existsSync(join(dir, OLD))).toBe(false)
}, 30000)

test('a run registers its repo once, and markers without a worktree are removed', async () => {
  const sb = sandbox()
  const args = ['run', '--brief', sb.brief(), '--dir', sb.repo, '--kind', 'transcribe']
  await sb.fanout(args)
  await sb.fanout(args)
  const lines = readFileSync(join(sb.home, 'learned', 'repos.txt'), 'utf8')
    .trim()
    .split('\n')
  expect(lines).toHaveLength(1)
  expect(lines[0]).toEndWith('/.git')
  const wt = join(sb.home, 'worktrees')
  const orphan = join(wt, `${OLD}-a1.fanout-repo`)
  writeFileSync(orphan, '/nowhere/at/all')
  expect(await housekeep(sb)).toContain('and 1 markers')
  expect(existsSync(orphan)).toBe(false)
  expect(readdirSync(wt).filter((f) => f.endsWith('.fanout-repo'))).toHaveLength(2)
}, 60000)

test('a day-old log over 20 MB keeps its last whole lines', async () => {
  const sb = sandbox()
  mkdirSync(join(sb.home, 'logs'), { recursive: true })
  const big = join(sb.home, 'logs', `${OLD}.log`)
  const today = join(sb.home, 'logs', 'today.log')
  const body = '{"n":1234567890}\n'.repeat(1_300_000) + '{"last":true}\n'
  writeFileSync(big, body)
  writeFileSync(today, body)
  const t = new Date(Date.now() - 2 * DAY_MS)
  utimesSync(big, t, t)
  expect(await housekeep(sb)).toContain('trimmed 1 logs')
  expect(statSync(big).size).toBeLessThanOrEqual(1024 * 1024)
  expect(statSync(today).size).toBe(body.length)
  const kept = readFileSync(big, 'utf8').trim().split('\n')
  expect(JSON.parse(kept[0])).toEqual({ n: 1234567890 })
  expect(JSON.parse(kept[kept.length - 1])).toEqual({ last: true })
}, 60000)

test('ulidMs reads the time back and rejects other names', () => {
  expect(Math.abs((ulidMs(newId()) as number) - Date.now())).toBeLessThan(5000)
  expect(ulidMs('not-a-job-id')).toBeUndefined()
})
