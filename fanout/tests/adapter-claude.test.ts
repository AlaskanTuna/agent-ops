import { test, expect } from 'bun:test'
import { readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { randomUUID } from 'node:crypto'
import { sandbox } from './helpers/sandbox'

const FIX = (n: string) => resolve(import.meta.dir, 'fixtures/claude2', n)
const HEADER =
  'harness,model,efforts,tier,billing,price_in,price_cached,price_out,price_call,min_brief_bytes,data_class,status\n'
const row = (h: string, m: string) => `${h},${m},high|xhigh,3,subscription,,,,,0,any,active\n`
const MAIN = row('claude', 'claude-opus-5-6')
const SECOND = row('claude2', 'claude-opus-5-6')
const FAKE_PAID = 'fake2,f1-paid,medium,3,paid,1.00,0.10,2.00,,0,any,active\n'

type Sb = ReturnType<typeof sandbox>

/** A `claude` stub that records its env, then prints a fixture; the token picks the exit. */
function stubbed(sb: Sb, limitedToken = 'none'): string {
  const env = join(sb.home, 'stub-env')
  sb.bin(
    'claude',
    `#!/bin/sh\ncat > /dev/null\nenv > "${env}"\n` +
      `if [ "$CLAUDE_CODE_OAUTH_TOKEN" = "${limitedToken}" ]; then cat "${FIX('usage-limit.txt')}"; exit 1; fi\n` +
      `cat "${FIX('ok.txt')}"\n`
  )
  return env
}

/** Both accounts on file, each with its own token. */
function accounts(sb: Sb) {
  const main = `sk-ant-oat01-${randomUUID()}`
  const second = `sk-ant-oat01-${randomUUID()}`
  const file = join(sb.home, 'secrets')
  writeFileSync(file, `export CLAUDE_OAUTH_TOKEN="${main}"\nexport CLAUDE2_OAUTH_TOKEN="${second}"\n`)
  const env = { CLAUDE_OAUTH_TOKEN: undefined, CLAUDE2_OAUTH_TOKEN: undefined, FANOUT_SECRETS: file }
  return { main, second, env }
}

const JOB = (sb: Sb) => ['--brief', sb.brief('Rename foo to bar.'), '--dir', sb.repo, '--kind', 'inventory']

for (const [short, harness, dir] of [
  ['cc', 'claude', '.claude-main-fanout'],
  ['cc2', 'claude2', '.claude2-fanout']
] as const) {
  test(`${short}/<model> runs on the ${harness} account, recorded under its full name`, async () => {
    const sb = sandbox().at('2026-12-01T01:00:00Z')
    const stub = stubbed(sb)
    const a = accounts(sb)
    sb.catalog(HEADER + MAIN + SECOND)
    const spec = `${short}/claude-opus-5-6`
    const r = await sb.fanout(['run', ...JOB(sb), '--model', spec, '--expect', spec, '--pin'], { env: a.env })
    expect(r.code).toBe(0)
    expect(r.stdout).toContain(`harness=${harness} model=claude-opus-5-6 outcome=ok`)
    expect(r.stdout).not.toContain('FALLBACK')
    const env = readFileSync(stub, 'utf8').split('\n')
    expect(env).toContain(`CLAUDE_CODE_OAUTH_TOKEN=${harness === 'claude' ? a.main : a.second}`)
    expect(env).toContain(`CLAUDE_CONFIG_DIR=${join(sb.home, dir)}`)
    expect(r.stdout + r.stderr).not.toContain('sk-ant-oat01-')
    const [start] = sb.ledger().filter((e) => e.event === 'job_start')
    expect(start).toMatchObject({ harness, billing: 'subscription' })
  }, 30000)

  test(`--harness ${short} puts ${harness} first`, async () => {
    const sb = sandbox()
    sb.catalog(HEADER + MAIN + SECOND)
    const r = await sb.fanout(['pick', '--all', ...JOB(sb), '--tier', '3', '--harness', short])
    const cands = r.stdout.split('\n').filter((l) => l.startsWith('CAND '))
    expect(cands.map((l) => l.split(' ')[2])).toMatchObject({ 0: `${harness}/claude-opus-5-6` })
  }, 30000)
}

test('a usage limit on claude cools only claude', async () => {
  const sb = sandbox().at('2026-12-01T01:00:00Z')
  const a = accounts(sb)
  stubbed(sb, a.main)
  sb.catalog(HEADER + MAIN + SECOND)
  const r = await sb.fanout(['run', ...JOB(sb), '--model', 'cc/claude-opus-5-6'], { env: a.env })
  // claude2 ranks before claude for every model, so nothing falls back from claude to it.
  expect(r.stdout).toContain('Tried: claude/claude-opus-5-6 (quota_exhausted)')
  const second = await sb.fanout(['run', ...JOB(sb), '--model', 'cc2/claude-opus-5-6'], { env: a.env })
  expect(second.stdout).toContain('harness=claude2 model=claude-opus-5-6 outcome=ok')
  const hits = sb.ledger().filter((e) => e.event === 'limit_hit')
  expect(hits).toHaveLength(1)
  expect(hits[0]).toMatchObject({ harness: 'claude', scope: 'account', outcome: 'quota_exhausted' })
}, 30000)

test('without its token claude is skipped with a note', async () => {
  const sb = sandbox().at('2026-12-01T01:00:00Z')
  stubbed(sb)
  sb.catalog(HEADER + MAIN + FAKE_PAID)
  const env = { CLAUDE_OAUTH_TOKEN: undefined, FANOUT_SECRETS: join(sb.home, 'missing') }
  const r = await sb.fanout(['run', ...JOB(sb), '--tier', '3'], { env })
  expect(r.stdout).toContain('NOTE claude: no CLAUDE_OAUTH_TOKEN on file')
  expect(r.stdout).toContain('harness=fake2')
}, 30000)

test('claude ranks after claude2 and before paid rows', async () => {
  const sb = sandbox()
  sb.catalog(
    HEADER +
      MAIN +
      SECOND +
      row('claude2', 'claude-sonnet-5-5') +
      row('claude', 'claude-sonnet-5-6') +
      FAKE_PAID +
      row('fake', 'f1-a')
  )
  const r = await sb.fanout(['pick', '--all', ...JOB(sb), '--tier', '3'])
  const cands = r.stdout.split('\n').filter((l) => l.startsWith('CAND '))
  expect(cands.map((l) => l.split(' ')[2])).toEqual([
    'fake/f1-a',
    'claude2/claude-sonnet-5-5',
    'claude2/claude-opus-5-6',
    'claude/claude-sonnet-5-6',
    'claude/claude-opus-5-6',
    'fake2/f1-paid'
  ])
}, 30000)
