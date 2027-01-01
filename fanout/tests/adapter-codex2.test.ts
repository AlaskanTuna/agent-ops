import { test, expect } from 'bun:test'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { CodexAdapter } from '../src/adapters/codex'
import { adapterFor } from '../src/adapters/index'
import { sandbox } from './helpers/sandbox'

const FIX = (n: string) => resolve(import.meta.dir, 'fixtures/codex', n)

const HEADER = 'harness,model,efforts,tier,billing,data_class,status\n'
const BOTH =
  HEADER +
  'codex,gpt-6-luna,medium|low,1,subscription,any,active\n' +
  'codex,gpt-6-sol,medium|low,1,subscription,any,active\n' +
  'codex2,gpt-6-luna,medium|low,1,subscription,any,active\n' +
  'codex2,gpt-6-sol,medium|low,1,subscription,any,active\n' +
  'fake,f1-a,medium,1,subscription,any,active\n'

type Sb = ReturnType<typeof sandbox>

/** The second account's home; without it the codex2 harness is unavailable. */
function account2(sb: Sb): string {
  const dir = join(sb.home, '.codex-2')
  mkdirSync(dir, { recursive: true })
  return dir
}

/**
 * One `codex` binary for both accounts, as on a real machine: the account is
 * whatever CODEX_HOME says. Account 1 hits its usage limit, account 2 works.
 * Each call records the CODEX_HOME it saw.
 */
function codexStub(sb: Sb, opts: { limited?: 'first' | 'second' | 'none'; models?: string } = {}): void {
  const limited = opts.limited ?? 'first'
  const models = opts.models ?? ''
  sb.bin(
    'codex',
    `#!/bin/sh
echo "$*|$CODEX_HOME" >> "$HOME/codex-calls"
if [ "$1" = debug ]; then
  cat "${models}"
  exit 0
fi
if [ "$1" = login ]; then exit 0; fi
cat > /dev/null
case "$CODEX_HOME" in
  *.codex-2) ${limited === 'second' ? `cat "${FIX('usage-limit.txt')}"; exit 1` : `cat "${FIX('ok.txt')}"; exit 0`} ;;
  *) ${limited === 'first' ? `cat "${FIX('usage-limit.txt')}"; exit 1` : `cat "${FIX('ok.txt')}"; exit 0`} ;;
esac
`
  )
}

function calls(sb: Sb): string[] {
  const p = join(sb.home, 'codex-calls')
  return existsSync(p)
    ? readFileSync(p, 'utf8')
        .split('\n')
        .filter((l) => l !== '')
    : []
}

const RUN = (sb: Sb) => [
  'run',
  '--brief',
  sb.brief('Rename foo in a.txt to bar, nothing else.'),
  '--dir',
  sb.repo,
  '--kind',
  'inventory'
]
const PICK = (sb: Sb) => ['pick', '--all', '--brief', sb.brief(), '--dir', sb.repo, '--kind', 'transcribe']

function cands(stdout: string): string[] {
  return stdout
    .split('\n')
    .filter((l) => l.startsWith('CAND '))
    .map((l) => l.split(' ')[2])
}

test('codex2 builds the codex argv with CODEX_HOME forced to ~/.codex-2', () => {
  const home = process.env.HOME
  process.env.HOME = '/tmp/some-home'
  try {
    const a = adapterFor('codex2') as CodexAdapter
    const input = {
      model: 'gpt-6-luna',
      effort: 'medium',
      cwd: '/tmp/wt',
      briefPath: '/tmp/b.md',
      job: 'J1',
      outDir: '/tmp/logs',
      timeoutS: 1500,
      maxTurns: 8,
      bypass: false,
      allow: []
    }
    const built = a.build(input)
    expect(a.name).toBe('codex2')
    expect(built.argv).toEqual(adapterFor('codex').build(input).argv)
    expect(built.env).toEqual({ SHLVL: '1', CODEX_HOME: '/tmp/some-home/.codex-2' })
    expect(a.rules).toEqual(new CodexAdapter().rules)
    expect(a.rules.length).toBeGreaterThan(0)
    expect(a.envAllow).toEqual(['CODEX_HOME'])
  } finally {
    if (home === undefined) delete process.env.HOME
    else process.env.HOME = home
  }
})

test('the worker sees ~/.codex-2 even when the caller exports another CODEX_HOME', async () => {
  const sb = sandbox()
  const home2 = account2(sb)
  sb.catalog(HEADER + 'codex2,gpt-6-luna,medium|low,1,subscription,any,active\n')
  codexStub(sb, { limited: 'none' })
  const r = await sb.fanout(RUN(sb), { env: { CODEX_HOME: '/somewhere/else' } })
  expect(r.stdout.split('\n')[0]).toMatch(/harness=codex2 model=gpt-6-luna outcome=ok/)
  const exec = calls(sb).find((l) => l.startsWith('exec '))
  expect(exec?.endsWith(`|${home2}`)).toBe(true)
}, 30000)

test('a quota on codex falls back to the same model on codex2, and only codex cools', async () => {
  const sb = sandbox().at('2026-11-15T01:00:00Z')
  account2(sb)
  sb.catalog(BOTH)
  codexStub(sb)
  const r = await sb.fanout(RUN(sb))
  expect(r.code).toBe(0)
  const lines = r.stdout.split('\n')
  expect(lines[0]).toMatch(/^FANOUT job=\w{26} harness=codex2 model=gpt-6-luna outcome=ok attempt=2$/)
  expect(lines[1]).toMatch(/^FALLBACK codex\/gpt-6-luna quota_exhausted .* -> codex2\/gpt-6-luna\./)
  const hit = sb.ledger().find((e) => e.event === 'limit_hit')
  expect(hit).toMatchObject({ harness: 'codex', scope: 'account', outcome: 'quota_exhausted' })
  const pick = await sb.fanout(PICK(sb))
  const list = cands(pick.stdout)
  expect(list.some((c) => c.startsWith('codex/'))).toBe(false)
  expect(list).toContain('codex2/gpt-6-luna')
  expect(list).toContain('codex2/gpt-6-sol')
}, 30000)

test('a quota on codex2 leaves codex routable', async () => {
  const sb = sandbox().at('2026-11-15T01:00:00Z')
  account2(sb)
  // codex2 is the only row that sorts first: pin it
  sb.catalog(BOTH)
  codexStub(sb, { limited: 'second' })
  const r = await sb.fanout([...RUN(sb), '--model', 'codex2/gpt-6-luna'])
  expect(r.code).toBe(0)
  const hit = sb.ledger().find((e) => e.event === 'limit_hit')
  expect(hit).toMatchObject({ harness: 'codex2', scope: 'account' })
  const pick = await sb.fanout(PICK(sb))
  const list = cands(pick.stdout)
  expect(list.some((c) => c.startsWith('codex2/'))).toBe(false)
  expect(list).toContain('codex/gpt-6-luna')
  expect(list).toContain('codex/gpt-6-sol')
}, 30000)

test('codex2 ranks right after the same model on codex', async () => {
  const sb = sandbox()
  account2(sb)
  sb.catalog(BOTH)
  const r = await sb.fanout(PICK(sb))
  expect(cands(r.stdout)).toEqual([
    'codex/gpt-6-luna',
    'codex2/gpt-6-luna',
    'codex/gpt-6-sol',
    'codex2/gpt-6-sol',
    'fake/f1-a'
  ])
}, 30000)

test('without ~/.codex-2 codex2 is never picked and the doctor skips it', async () => {
  const sb = sandbox()
  sb.catalog(BOTH)
  codexStub(sb, { limited: 'none' })
  const pick = await sb.fanout(PICK(sb))
  expect(pick.stdout).not.toContain('codex2/')
  expect(pick.stdout).toContain('codex/gpt-6-luna')
  const doctor = await sb.fanout(['doctor'])
  expect(doctor.stdout).toMatch(/^SKIP adapter-codex2: .*\.codex-2/m)
  expect(doctor.stdout).not.toMatch(/^(WARN|FAIL) adapter-codex2/m)
  expect(doctor.stdout).toMatch(/^PASS adapter-codex:/m)
  const pinned = await sb.fanout([...RUN(sb), '--model', 'codex2/gpt-6-luna'])
  expect(pinned.stdout + pinned.stderr).not.toContain('harness=codex2')
}, 60000)

test('with ~/.codex-2 the doctor runs login status under that account', async () => {
  const sb = sandbox()
  const home2 = account2(sb)
  sb.catalog(BOTH)
  codexStub(sb, { limited: 'none' })
  const doctor = await sb.fanout(['doctor'])
  expect(doctor.stdout).toMatch(/^PASS adapter-codex2:/m)
  expect(calls(sb)).toContain(`login status|${home2}`)
}, 60000)

function modelsFile(sb: Sb, slugs: string[]): string {
  const p = join(sb.home, 'models.json')
  writeFileSync(
    p,
    JSON.stringify({
      models: slugs.map((slug) => ({
        slug,
        supported_reasoning_levels: [{ effort: 'low' }, { effort: 'medium' }, { effort: 'high' }]
      }))
    })
  )
  return p
}

function auto(sb: Sb, key: string): Record<string, unknown> | undefined {
  const rows = (sb.learned('catalog.auto.json') as { rows?: Record<string, unknown>[] }[]).flatMap((l) => l.rows ?? [])
  return rows.find((r) => `${r.harness}/${r.model}` === key)
}

test('discovery lists codex2 models under ~/.codex-2 and skips it without the home', async () => {
  const sb = sandbox()
  const home2 = account2(sb)
  sb.catalog(HEADER + 'codex,gpt-6-luna,medium|low,1,subscription,any,active\n')
  codexStub(sb, { limited: 'none', models: modelsFile(sb, ['gpt-6-luna', 'gpt-6.2-astra']) })
  const r = await sb.fanout(['upkeep', '--only', 'discover'])
  expect(r.code).toBe(0)
  expect(calls(sb)).toContain(`debug models|${home2}`)
  expect(auto(sb, 'codex2/gpt-6.2-astra')).toMatchObject({ billing: 'subscription', status: 'trial' })

  const bare = sandbox()
  bare.catalog(HEADER + 'codex,gpt-6-luna,medium|low,1,subscription,any,active\n')
  codexStub(bare, { limited: 'none', models: modelsFile(bare, ['gpt-6-luna']) })
  await bare.fanout(['upkeep', '--only', 'discover'])
  expect(calls(bare).some((c) => c.includes('.codex-2'))).toBe(false)
  expect(calls(bare)).toHaveLength(1)
}, 60000)

test('a discovered codex2 row inherits tier, status and efforts from the codex row', async () => {
  const sb = sandbox()
  account2(sb)
  // codex row: tier 3 through the user's wildcard; no codex2 line anywhere
  sb.catalog(
    HEADER + 'codex,gpt-6-luna,medium|low,1,subscription,any,active\nfake,f1-a,medium,1,subscription,any,active\n'
  )
  sb.catalogPrivate('harness,model,tier\ncodex,*,3\n')
  codexStub(sb, { limited: 'none', models: modelsFile(sb, ['gpt-6-luna']) })
  await sb.fanout(['upkeep', '--only', 'discover'])
  expect(auto(sb, 'codex2/gpt-6-luna')).toBeDefined()
  const r = await sb.fanout(PICK(sb))
  const lines = r.stdout.split('\n').filter((l) => l.startsWith('CAND '))
  const row = lines.find((l) => l.includes(' codex2/gpt-6-luna '))
  expect(row).toContain('tier=3')
  expect(row).toContain('status=active')
  expect(row).toContain('effort=medium')
  const order = cands(r.stdout)
  expect(order.indexOf('codex2/gpt-6-luna')).toBe(order.indexOf('codex/gpt-6-luna') + 1)
}, 60000)

test('a codex2 wildcard line overrides the inherited tier', async () => {
  const sb = sandbox()
  account2(sb)
  sb.catalog(
    HEADER + 'codex,gpt-6-luna,medium|low,1,subscription,any,active\nfake,f1-a,medium,1,subscription,any,active\n'
  )
  sb.catalogPrivate('harness,model,tier\ncodex,*,3\ncodex2,*,2\n')
  codexStub(sb, { limited: 'none', models: modelsFile(sb, ['gpt-6-luna']) })
  await sb.fanout(['upkeep', '--only', 'discover'])
  const r = await sb.fanout(PICK(sb))
  const row = r.stdout.split('\n').find((l) => l.startsWith('CAND ') && l.includes(' codex2/gpt-6-luna '))
  expect(row).toContain('tier=2')
}, 60000)
