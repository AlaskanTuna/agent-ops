import { test, expect } from 'bun:test'
import { existsSync, mkdirSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { sandbox } from './helpers/sandbox'

const NO_PAID = 'harness,model,status\nfake2,f1-paid,retired\nfake3,f1-paid-b,retired\n'

function noWork(sb: ReturnType<typeof sandbox>) {
  expect(sb.ledger()).toEqual([])
  const logs = existsSync(join(sb.home, 'logs')) ? readdirSync(join(sb.home, 'logs')) : []
  expect(logs.filter((f) => f.endsWith('.chain') || f.endsWith('.log'))).toEqual([])
}

test('run refuses an unknown kind with exit 2 and lists the valid kinds', async () => {
  const sb = sandbox()
  const r = await sb.fanout(['run', '--brief', sb.brief(), '--dir', sb.repo, '--kind', 'bogus'])
  expect(r.code).toBe(2)
  expect(r.stderr).toContain('unknown kind bogus')
  expect(r.stderr).toMatch(/valid kinds: .*transcribe.*review/)
  noWork(sb)
}, 30000)

test('pick refuses an unknown kind with exit 2', async () => {
  const sb = sandbox()
  const r = await sb.fanout(['pick', '--brief', sb.brief(), '--dir', sb.repo, '--kind', 'dispatch'])
  expect(r.code).toBe(2)
  expect(r.stderr).toContain('unknown kind dispatch')
  expect(r.stderr).toContain('valid kinds:')
  expect(r.stdout).not.toContain('PICK')
}, 30000)

test('an empty or whitespace-only brief is refused with exit 2', async () => {
  const sb = sandbox()
  for (const text of ['', '  \n\t \n']) {
    const r = await sb.fanout(['run', '--brief', sb.brief(text), '--dir', sb.repo, '--kind', 'transcribe'])
    expect(r.code).toBe(2)
    expect(r.stderr).toContain('is empty')
  }
  const p = await sb.fanout(['pick', '--brief', sb.brief(''), '--dir', sb.repo, '--kind', 'transcribe'])
  expect(p.code).toBe(2)
  noWork(sb)
}, 30000)

test('an unreadable brief is refused with exit 2', async () => {
  const sb = sandbox()
  const dir = join(sb.home, 'a-directory')
  mkdirSync(dir)
  const r = await sb.fanout(['run', '--brief', dir, '--dir', sb.repo, '--kind', 'transcribe'])
  expect(r.code).toBe(2)
  expect(r.stderr).toContain('cannot read brief')
  noWork(sb)
}, 30000)

test('--detach surfaces the refusals in the parent at once', async () => {
  const sb = sandbox()
  const bad = await sb.fanout(['run', '--detach', '--brief', sb.brief(), '--dir', sb.repo, '--kind', 'bogus'])
  expect(bad.code).toBe(2)
  expect(bad.stdout).not.toContain('JOB')
  expect(bad.stderr).toContain('unknown kind bogus')
  const empty = await sb.fanout(['run', '--detach', '--brief', sb.brief(''), '--dir', sb.repo, '--kind', 'transcribe'])
  expect(empty.code).toBe(2)
  expect(empty.stdout).not.toContain('JOB')
  noWork(sb)
}, 30000)

test('review is a read-only kind: a clean exit with no changed file is ok, not no_effect', async () => {
  const sb = sandbox().at('2026-11-15T01:00:00Z')
  sb.catalogPrivate(NO_PAID)
  sb.script({ 'fake/f2-a': ['ok_no_write'] })
  const r = await sb.fanout(['run', '--brief', sb.brief(), '--dir', sb.repo, '--kind', 'review'])
  expect(r.code).toBe(0)
  expect(r.stdout.split('\n')[0]).toMatch(/model=f2-a outcome=ok/)
  expect(sb.ledger().find((e) => e.event === 'job_start')).toMatchObject({ kind: 'review', tier: 2 })
}, 30000)
