import { test, expect } from 'bun:test'
import { readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { randomUUID } from 'node:crypto'
import { sandbox } from './helpers/sandbox'
import { Claude2Adapter } from '../src/adapters/claude2'
import { adapterFor } from '../src/adapters/index'

const FIX = (n: string) => resolve(import.meta.dir, 'fixtures/claude2', n)

const HEADER =
  'harness,model,efforts,tier,billing,price_in,price_cached,price_out,price_call,min_brief_bytes,data_class,status\n'
const SONNET = 'claude2,claude-sonnet-5-5,high|xhigh,3,subscription,,,,,0,any,active\n'
const OPUS = 'claude2,claude-opus-5-5,high|xhigh,3,subscription,,,,,0,any,active\n'
const FAKE_PAID = 'fake2,f1-paid,medium,3,paid,1.00,0.10,2.00,,0,any,active\n'

type Sb = ReturnType<typeof sandbox>

/** A `claude` stub that records its argv and env, then prints a fixture. */
function stubbed(sb: Sb, fix: string, exit: string): { argv: string; env: string } {
  const argv = join(sb.home, 'stub-argv')
  const env = join(sb.home, 'stub-env')
  sb.bin(
    'claude',
    `#!/bin/sh\nprintf '%s\\n' "$@" > "${argv}"\ncat > /dev/null\nenv > "${env}"\ncat "${fix}"\nexit ${exit}\n`
  )
  return { argv, env }
}

function secrets(sb: Sb, token: string): string {
  const p = join(sb.home, 'secrets')
  writeFileSync(p, `export CLAUDE2_OAUTH_TOKEN="${token}"\n`)
  return p
}

function lines(p: string): string[] {
  return readFileSync(p, 'utf8')
    .split('\n')
    .filter((l) => l !== '')
}

const RUN = (sb: Sb) => [
  'run',
  '--brief',
  sb.brief('Rename foo to bar in a.txt, nothing else.'),
  '--dir',
  sb.repo,
  '--kind',
  'inventory',
  '--tier',
  '3'
]

test('claude2 is registered', () => {
  expect(adapterFor('claude2')).toBeInstanceOf(Claude2Adapter)
})

test('the worker runs on the OAuth token in its own empty config dir, with no proxy', async () => {
  const sb = sandbox().at('2026-12-01T01:00:00Z')
  const token = `sk-ant-oat01-${randomUUID()}`
  const stub = stubbed(sb, FIX('ok.txt'), '0')
  sb.catalog(HEADER + SONNET)
  const r = await sb.fanout(RUN(sb), {
    env: {
      CLAUDE2_OAUTH_TOKEN: undefined,
      FANOUT_SECRETS: secrets(sb, token),
      ANTHROPIC_BASE_URL: 'http://127.0.0.1:9',
      ANTHROPIC_API_KEY: 'caller-key'
    }
  })
  expect(r.code).toBe(0)
  expect(lines(stub.argv)).toEqual([
    '-p',
    '--model',
    'claude-sonnet-5-5',
    '--effort',
    'high',
    '--permission-mode',
    'acceptEdits',
    '--max-turns',
    '120',
    '--output-format',
    'json'
  ])
  const env = new Map(lines(stub.env).map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]))
  expect(env.get('CLAUDE_CODE_OAUTH_TOKEN')).toBe(token)
  expect(env.get('CLAUDE_CONFIG_DIR')).toBe(join(sb.home, '.claude2-fanout'))
  expect(env.has('ANTHROPIC_BASE_URL')).toBe(false)
  expect(env.has('ANTHROPIC_API_KEY')).toBe(false)
  expect(env.has('ANTHROPIC_AUTH_TOKEN')).toBe(false)
  expect(r.stdout).not.toContain(token)
  expect(r.stderr).not.toContain(token)
  const [start] = sb.ledger().filter((e) => e.event === 'job_start')
  expect(start).toMatchObject({ harness: 'claude2', model: 'claude-sonnet-5-5', billing: 'subscription' })
}, 30000)

test('no token on file skips claude2 and preflight reports auth_error', async () => {
  const sb = sandbox().at('2026-12-01T01:00:00Z')
  stubbed(sb, FIX('ok.txt'), '0')
  sb.catalog(HEADER + SONNET + FAKE_PAID)
  const env = { CLAUDE2_OAUTH_TOKEN: undefined, FANOUT_SECRETS: join(sb.home, 'missing') }
  const r = await sb.fanout(RUN(sb), { env })
  expect(r.code).toBe(0)
  expect(r.stdout).toContain('NOTE claude2: no CLAUDE2_OAUTH_TOKEN on file')
  const [start] = sb.ledger().filter((e) => e.event === 'job_start')
  expect(start).toMatchObject({ harness: 'fake2', model: 'f1-paid' })
}, 30000)

test('a usage limit cools the whole account, even when it arrives as HTTP 429', () => {
  const a = new Claude2Adapter()
  const c = a.classify(
    { exit: 1, stdout: readFileSync(FIX('usage-limit.txt'), 'utf8'), stderr: '', timedOut: false },
    Date.parse('2026-12-01T01:00:00Z')
  )
  expect(c).toMatchObject({ outcome: 'quota_exhausted', scope: 'account', pattern: 'claude2-usage-limit' })
})

test('a plain 429 stays a rate limit, and a clean result that mentions a limit stays ok', () => {
  const a = new Claude2Adapter()
  const now = Date.parse('2026-12-01T01:00:00Z')
  const plain = '{"type":"result","is_error":true,"api_error_status":429,"result":"overloaded"}'
  expect(a.classify({ exit: 1, stdout: plain, stderr: '', timedOut: false }, now).outcome).toBe('rate_limited')
  const clean = '{"type":"result","is_error":false,"result":"Docs now say: usage limit reached means wait."}'
  expect(a.classify({ exit: 0, stdout: clean, stderr: '', timedOut: false }, now).outcome).toBe('ok')
})

test('claude2 ranks after other subscription rows of its tier, Sonnet before Opus, before paid rows', async () => {
  const sb = sandbox()
  sb.catalog(HEADER + OPUS + SONNET + 'fake,f1-a,medium,3,subscription,,,,,0,any,active\n' + FAKE_PAID)
  const r = await sb.fanout([
    'pick',
    '--all',
    '--brief',
    sb.brief(),
    '--dir',
    sb.repo,
    '--kind',
    'inventory',
    '--tier',
    '3'
  ])
  const cands = r.stdout
    .split('\n')
    .filter((l) => l.startsWith('CAND '))
    .map((l) => l.split(' ')[2])
  expect(cands).toEqual(['fake/f1-a', 'claude2/claude-sonnet-5-5', 'claude2/claude-opus-5-5', 'fake2/f1-paid'])
}, 30000)
