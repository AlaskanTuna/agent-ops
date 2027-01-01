import { test, expect } from 'bun:test'
import { mkdirSync, readdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { sandbox } from './helpers/sandbox'

type SB = ReturnType<typeof sandbox>

function runArgs(sb: SB, extra: string[] = [], text = 'Rename foo in a.txt to bar, nothing else.') {
  return ['run', '--brief', sb.brief(text), '--dir', sb.repo, '--kind', 'transcribe', ...extra]
}

function file(sb: SB, name: string, body: string): string {
  const p = join(sb.home, name)
  writeFileSync(p, body)
  return p
}

function patchOf(stdout: string): string {
  const line = stdout.split('\n').find((l) => l.startsWith('PATCH='))
  return line ? readFileSync(line.slice('PATCH='.length), 'utf8') : ''
}

test('attached files and dirs are copied into the worktree and named in the brief', async () => {
  const sb = sandbox()
  sb.script({ 'fake/f1-a': ['inputs_probe'] })
  const target = file(sb, 'target.txt', 'TARGET-BODY\n')
  const dir = join(sb.home, 'refs')
  mkdirSync(join(dir, 'deep'), { recursive: true })
  writeFileSync(join(dir, 'deep', 'x.md'), 'DEEP-BODY\n')
  const r = await sb.fanout(runArgs(sb, ['--attach', target, '--attach', dir]))
  expect(r.code).toBe(0)
  const patch = patchOf(r.stdout)
  expect(patch).toContain('probe.txt')
  expect(patch).toContain('.fanout/inputs/refs/deep/x.md=DEEP-BODY')
  expect(patch).toContain('.fanout/inputs/target.txt=TARGET-BODY')
  expect(patch).toContain('Attached inputs (read-only copies): .fanout/inputs/target.txt, .fanout/inputs/refs')
})

test('attachments never appear in the patch', async () => {
  const sb = sandbox()
  sb.script({ 'fake/f1-a': ['inputs_probe'] })
  const target = file(sb, 'target.txt', 'TARGET-BODY\n')
  const r = await sb.fanout(runArgs(sb, ['--attach', target]))
  expect(r.code).toBe(0)
  const files = patchOf(r.stdout)
    .split('\n')
    .filter((l) => l.startsWith('diff --git'))
  expect(files.some((l) => l.includes('probe.txt'))).toBe(true)
  expect(files.some((l) => l.includes('.fanout'))).toBe(false)
})

test('a worker that writes nothing is still no_effect with attachments', async () => {
  const sb = sandbox()
  sb.script({ 'fake/f1-a': ['ok_no_write'] })
  const target = file(sb, 'target.txt', 'TARGET-BODY\n')
  const r = await sb.fanout(runArgs(sb, ['--attach', target, '--pin']))
  expect(r.stdout).toContain('no_effect')
  expect(patchOf(r.stdout)).not.toContain('.fanout')
})

test('a missing attach path refuses with exit 2 before any job', async () => {
  const sb = sandbox()
  const r = await sb.fanout(runArgs(sb, ['--attach', join(sb.home, 'nope.txt')]))
  expect(r.code).toBe(2)
  expect(r.stderr).toContain('attach path does not exist')
  expect(sb.ledger().filter((e) => e.event === 'job_start')).toHaveLength(0)
})

test('a missing attach path also refuses in the --detach parent', async () => {
  const sb = sandbox()
  const r = await sb.fanout(runArgs(sb, ['--detach', '--attach', join(sb.home, 'nope.txt')]))
  expect(r.code).toBe(2)
  expect(r.stdout).not.toContain('JOB ')
})

test('attachments over the size cap are refused', async () => {
  const sb = sandbox()
  const big = join(sb.home, 'big.bin')
  writeFileSync(big, Buffer.alloc(21 * 1024 * 1024))
  const r = await sb.fanout(runArgs(sb, ['--attach', big]))
  expect(r.code).toBe(2)
  expect(r.stderr).toContain('attachments are 21.0 MB; the cap is 20 MB')
})

test('two attachments with one name are refused', async () => {
  const sb = sandbox()
  const a = file(sb, 'same.txt', 'a')
  mkdirSync(join(sb.home, 'other'))
  const b = join(sb.home, 'other', 'same.txt')
  writeFileSync(b, 'b')
  const r = await sb.fanout(runArgs(sb, ['--attach', a, '--attach', b]))
  expect(r.code).toBe(2)
  expect(r.stderr).toContain('two attachments are named same.txt')
})

test('--dry-run shows what would be attached and starts no job', async () => {
  const sb = sandbox()
  const target = file(sb, 'target.txt', 'T')
  const r = await sb.fanout(runArgs(sb, ['--attach', target, '--dry-run']))
  expect(r.code).toBe(0)
  expect(r.stdout).toContain(`ATTACH .fanout/inputs/target.txt <- ${target}`)
  expect(sb.ledger().filter((e) => e.event === 'job_start')).toHaveLength(0)
})

test('a fallback attempt gets the inputs too', async () => {
  const sb = sandbox()
  sb.script({ 'fake/f1-a': ['rate_limited'], 'fake/f1-b': ['inputs_probe'] })
  const target = file(sb, 'target.txt', 'TARGET-BODY\n')
  const r = await sb.fanout(runArgs(sb, ['--attach', target]))
  expect(r.code).toBe(0)
  expect(r.stdout).toContain('FALLBACK')
  expect(patchOf(r.stdout)).toContain('.fanout/inputs/target.txt=TARGET-BODY')
})

test('a brief naming an outside absolute path that was not attached draws a NOTE', async () => {
  const sb = sandbox()
  const ref = file(sb, 'ref.txt', 'R')
  const r = await sb.fanout(runArgs(sb, ['--dry-run'], `Compare a.txt with ${ref}, nothing else.`))
  expect(r.stderr).toContain(
    `NOTE brief mentions ${ref} outside the worktree; workers may not be able to read it — pass --attach`
  )
})

test('no NOTE for an attached path, a path inside the dir, or a missing path', async () => {
  const sb = sandbox()
  const ref = file(sb, 'ref.txt', 'R')
  const text = `See ${ref}, ${join(sb.repo, 'a.txt')} and /no/such/place/file.txt.`
  const r = await sb.fanout(runArgs(sb, ['--dry-run', '--attach', ref], text))
  expect(r.stderr).not.toContain('NOTE brief mentions')
})

test('a plain (non-git) dir gets the inputs and is cleaned afterwards', async () => {
  const sb = sandbox()
  sb.script({ 'fake/f1-a': ['inputs_probe'] })
  const plain = join(sb.home, 'plain')
  mkdirSync(plain)
  const target = file(sb, 'target.txt', 'TARGET-BODY\n')
  const args = ['run', '--brief', sb.brief('x'), '--dir', plain, '--kind', 'transcribe', '--attach', target]
  const r = await sb.fanout(args)
  expect(r.code).toBe(0)
  expect(readFileSync(join(plain, 'probe.txt'), 'utf8')).toMatch(/\.fanout\/inputs-\w+\/target\.txt=TARGET-BODY/)
  expect(existsSync(join(plain, '.fanout'))).toBe(false)
})

test('a plain dir keeps its own .fanout/inputs, and the brief names the job folder', async () => {
  const sb = sandbox()
  sb.script({ 'fake/f1-a': ['inputs_probe'] })
  const plain = join(sb.home, 'plain')
  mkdirSync(join(plain, '.fanout', 'inputs'), { recursive: true })
  writeFileSync(join(plain, '.fanout', 'inputs', 'target.txt'), 'MINE\n')
  const target = file(sb, 'target.txt', 'TARGET-BODY\n')
  const brief = sb.brief('Read .fanout/inputs/target.txt and copy it.')
  const r = await sb.fanout(['run', '--brief', brief, '--dir', plain, '--kind', 'transcribe', '--attach', target])
  expect(r.code).toBe(0)
  expect(readFileSync(join(plain, '.fanout', 'inputs', 'target.txt'), 'utf8')).toBe('MINE\n')
  expect(readdirSync(join(plain, '.fanout'))).toEqual(['inputs'])
  const probe = readFileSync(join(plain, 'probe.txt'), 'utf8')
  const dir = /(\.fanout\/inputs-\w+)\/target\.txt=TARGET-BODY/.exec(probe)?.[1]
  expect(dir).toBeDefined()
  expect(probe).toContain(`Read ${dir}/target.txt and copy it.`)
  expect(probe).toContain(`Attached inputs (read-only copies): ${dir}/target.txt`)
})

test('a second attempt in a plain dir names its own inputs folder', async () => {
  const sb = sandbox()
  sb.script({ 'fake/f1-a': ['rate_limited'], 'fake2/f1-b': ['inputs_probe'], 'fake/f1-b': ['inputs_probe'] })
  const plain = join(sb.home, 'plain')
  mkdirSync(plain)
  const target = file(sb, 'target.txt', 'TARGET-BODY\n')
  const brief = sb.brief('Read .fanout/inputs/target.txt.')
  const r = await sb.fanout(['run', '--brief', brief, '--dir', plain, '--kind', 'transcribe', '--attach', target])
  expect(r.stdout).toContain('FALLBACK fake/f1-a')
  const end = sb.ledger().findLast((e) => e.event === 'job_end')
  expect(end?.outcome).toBe('ok')
  if (existsSync(join(plain, 'probe.txt'))) {
    const probe = readFileSync(join(plain, 'probe.txt'), 'utf8')
    expect(probe).toContain(`.fanout/inputs-${end?.job}/target.txt=TARGET-BODY`)
    expect(probe).toContain(`Read .fanout/inputs-${end?.job}/target.txt.`)
  } else throw new Error('the second attempt did not run the probe')
})

test("another job's inputs in a plain dir do not count as this job's edits", async () => {
  const sb = sandbox()
  sb.script({ 'fake/f1-a': ['rate_limited'] })
  const plain = join(sb.home, 'plain')
  mkdirSync(plain)
  const target = file(sb, 'target.txt', 'TARGET-BODY\n')
  // The stand-in adds a second job's inputs while the first worker runs.
  const other = join(plain, '.fanout', 'inputs-OTHER')
  const real = Bun.which('bun')
  const act = `case "$*" in *fake-worker*rate_limited*) mkdir -p "${other}"; echo x > "${other}/y";; esac`
  sb.bin('bun', `#!/bin/sh\n${act}\nexec "${real}" "$@"\n`)
  const r = await sb.fanout(['run', '--brief', sb.brief(), '--dir', plain, '--kind', 'transcribe', '--attach', target])
  expect(existsSync(other)).toBe(true)
  expect(r.stdout).toContain('FALLBACK fake/f1-a')
  expect(r.code).toBe(0)
})
