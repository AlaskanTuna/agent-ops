import { test, expect } from 'bun:test'
import { sandbox } from './helpers/sandbox'

const BASE = '2026-11-15T01:00:00Z'

type SB = ReturnType<typeof sandbox>

function runArgs(sb: SB, extra: string[] = []) {
  return [
    'run',
    '--brief',
    sb.brief('Rename foo in a.txt to bar, nothing else.'),
    '--dir',
    sb.repo,
    '--kind',
    'transcribe',
    '--dry-run',
    ...extra
  ]
}

// An auto-catalog entry that only records what the CLI supports, for a row the
// default catalog already defines (fake/f1-a prefers medium|low).
function supported(sb: SB, levels: string): void {
  sb.seedLearned('catalog.auto.json', [{ rows: [{ harness: 'fake', model: 'f1-a', efforts_supported: levels }] }])
}

function autoRows(sb: SB): Record<string, unknown>[] {
  const lines = sb.learned('catalog.auto.json') as { rows?: Record<string, unknown>[] }[]
  return lines.flatMap((l) => l.rows ?? [])
}

test('a supported level works even when the efforts column does not list it', async () => {
  const sb = sandbox().at(BASE)
  supported(sb, 'low|medium|high|xhigh|max')
  const r = await sb.fanout(runArgs(sb, ['--effort', 'max']))
  expect(r.code).toBe(0)
  expect(r.stdout).toMatch(/^DRYRUN fake\/f1-a effort=max /m)
  expect(r.stderr).not.toContain('NOTE effort')
}, 30000)

test('an unsupported level clamps to the next lower supported one with a NOTE', async () => {
  const sb = sandbox().at(BASE)
  supported(sb, 'low|medium|high|xhigh')
  const r = await sb.fanout(runArgs(sb, ['--effort', 'max']))
  expect(r.code).toBe(0)
  expect(r.stdout).toMatch(/^DRYRUN fake\/f1-a effort=xhigh /m)
  expect(r.stderr).toContain('NOTE effort max → xhigh for fake/f1-a (supported: low|medium|high|xhigh)')
}, 30000)

test('with nothing lower the next higher supported level is used', async () => {
  const sb = sandbox().at(BASE)
  supported(sb, 'high|xhigh')
  const r = await sb.fanout(runArgs(sb, ['--effort', 'low']))
  expect(r.code).toBe(0)
  expect(r.stdout).toMatch(/^DRYRUN fake\/f1-a effort=high /m)
  expect(r.stderr).toContain('NOTE effort low → high for fake/f1-a (supported: high|xhigh)')
}, 30000)

test('without supported levels the efforts column is the allowed set', async () => {
  const sb = sandbox().at(BASE)
  const r = await sb.fanout(runArgs(sb, ['--effort', 'high']))
  expect(r.code).toBe(0)
  expect(r.stdout).toMatch(/^DRYRUN fake\/f1-a effort=medium /m)
  expect(r.stderr).toContain('NOTE effort high → medium for fake/f1-a (supported: low|medium)')
}, 30000)

test('a level off the scale is refused with the allowed list', async () => {
  const sb = sandbox().at(BASE)
  supported(sb, 'low|medium|high')
  const r = await sb.fanout(runArgs(sb, ['--effort', 'bogus']))
  expect(r.code).toBe(2)
  expect(r.stderr).toContain('effort bogus is not one of low|medium|high for fake/f1-a')
}, 30000)

test('supported levels survive a private catalog that replaces the efforts list', async () => {
  const sb = sandbox().at(BASE)
  supported(sb, 'low|medium|high|xhigh')
  sb.catalogPrivate('harness,model,efforts\nfake,f1-a,low\n')
  const r = await sb.fanout(runArgs(sb, ['--effort', 'xhigh']))
  expect(r.code).toBe(0)
  expect(r.stdout).toMatch(/^DRYRUN fake\/f1-a effort=xhigh /m)
}, 30000)

test('an auto row with its own supported levels takes them too', async () => {
  const sb = sandbox().at(BASE)
  sb.seedLearned('catalog.auto.json', [
    {
      rows: [
        {
          harness: 'fake',
          model: 'f9-auto',
          efforts: '',
          efforts_supported: 'low|medium|high|xhigh|max',
          tier: '1',
          billing: 'subscription',
          status: 'active'
        }
      ]
    }
  ])
  const r = await sb.fanout(runArgs(sb, ['--model', 'f9-auto', '--effort', 'max']))
  expect(r.code).toBe(0)
  expect(r.stdout).toMatch(/^DRYRUN fake\/f9-auto effort=max /m)
}, 30000)

test('a row with no effort option still refuses', async () => {
  const sb = sandbox().at(BASE)
  const r = await sb.fanout(runArgs(sb, ['--tier', '3', '--harness', 'fake3', '--effort', 'high']))
  expect(r.code).toBe(2)
  expect(r.stderr).toContain('fake3/f3-a takes no effort option')
}, 30000)

test('pick shows the supported levels of a row when known', async () => {
  const sb = sandbox().at(BASE)
  supported(sb, 'low|medium|high')
  const r = await sb.fanout(['pick', '--all', '--brief', sb.brief(), '--dir', sb.repo, '--kind', 'transcribe'])
  expect(r.stdout).toMatch(/^CAND \d+ fake\/f1-a .* supported=low\|medium\|high$/m)
  expect(r.stdout).not.toMatch(/^CAND \d+ fake\/f1-b .*supported=/m)
}, 30000)

test('a bad effort on a detached run is printed at once, not after a wait', async () => {
  const sb = sandbox().at(BASE)
  const start = Date.now()
  const r = await sb.fanout([
    'run',
    '--brief',
    sb.brief(),
    '--dir',
    sb.repo,
    '--kind',
    'transcribe',
    '--detach',
    '--effort',
    'bogus'
  ])
  expect(Date.now() - start).toBeLessThan(10000)
  expect(r.code).toBe(2)
  expect(r.stdout).toContain('FAILED detach')
  expect(r.stdout).toContain('effort bogus is not one of low|medium for fake/f1-a')
}, 30000)

test('a detached run on a row with no effort option fails at once with the reason', async () => {
  const sb = sandbox().at(BASE)
  const start = Date.now()
  const r = await sb.fanout([
    'run',
    '--brief',
    sb.brief(),
    '--dir',
    sb.repo,
    '--kind',
    'transcribe',
    '--tier',
    '3',
    '--harness',
    'fake3',
    '--detach',
    '--effort',
    'high'
  ])
  expect(Date.now() - start).toBeLessThan(10000)
  expect(r.code).toBe(2)
  expect(r.stdout).toContain('fake3/f3-a takes no effort option')
}, 30000)

test('discovery records the supported levels, ordered low to high', async () => {
  const sb = sandbox().at(BASE)
  const r = await sb.fanout(['upkeep', '--only', 'discover'], {
    env: {
      FANOUT_FAKE_MODELS: JSON.stringify({
        fake: [
          { model: 'f1-a', efforts_supported: ['max', 'low', 'high', 'medium'] },
          { model: 'f9-new', billing: 'subscription', efforts_supported: ['xhigh', 'low'] }
        ]
      })
    }
  })
  expect(r.code).toBe(0)
  const rows = autoRows(sb)
  // a model the default catalog already defines gets a stub row with the levels
  expect(rows.find((x) => x.model === 'f1-a')).toMatchObject({
    harness: 'fake',
    efforts_supported: 'low|medium|high|max'
  })
  // a new model keeps its other fields and gains the levels
  expect(rows.find((x) => x.model === 'f9-new')).toMatchObject({
    status: 'trial',
    billing: 'subscription',
    efforts_supported: 'low|xhigh'
  })
  const run = await sb.fanout(runArgs(sb, ['--effort', 'max']))
  expect(run.stdout).toMatch(/^DRYRUN fake\/f1-a effort=max /m)
}, 30000)

test('a later discovery fills an existing auto row and deletes nothing', async () => {
  const sb = sandbox().at(BASE)
  sb.seedLearned('catalog.auto.json', [
    {
      rows: [
        {
          harness: 'fake',
          model: 'f9-old',
          efforts: 'high',
          tier: '2',
          billing: 'subscription',
          status: 'trial',
          note: 'kept',
          price_in: '',
          family: 'f9-old'
        }
      ]
    }
  ])
  const r = await sb.fanout(['upkeep', '--only', 'discover'], {
    env: { FANOUT_FAKE_MODELS: JSON.stringify({ fake: [{ model: 'f9-old', efforts_supported: ['medium', 'high'] }] }) }
  })
  expect(r.code).toBe(0)
  expect(autoRows(sb).find((x) => x.model === 'f9-old')).toMatchObject({
    efforts: 'high',
    tier: '2',
    status: 'trial',
    note: 'kept',
    family: 'f9-old',
    efforts_supported: 'medium|high'
  })
}, 30000)

test('codex discovery reads supported_reasoning_levels', async () => {
  const sb = sandbox().at(BASE)
  const levels = (...e: string[]) => e.map((effort) => ({ effort, description: '' }))
  sb.catalog(
    sb.fixtureCatalog() +
      'codex,gpt-6-luna,medium|low|high,1,subscription,,,,,0,any,active,gpt-6-luna,,,,,\n' +
      'codex,gpt-6.2-sol,low,1,subscription,,,,,0,any,active,gpt-6.2-sol,,,,,\n'
  )
  const json = JSON.stringify({
    models: [
      { slug: 'gpt-6-luna', supported_reasoning_levels: levels('low', 'medium', 'high', 'xhigh', 'max') },
      { slug: 'gpt-6.2-sol', supported_reasoning_levels: levels('ultra', 'low', 'medium', 'high', 'xhigh', 'max') },
      { slug: 'gpt-plain' }
    ]
  })
  sb.bin('codex', `#!/bin/sh\ncat <<'EOF'\n${json}\nEOF\n`)
  const r = await sb.fanout(['upkeep', '--only', 'discover'])
  expect(r.code).toBe(0)
  const rows = autoRows(sb)
  expect(rows.find((x) => x.model === 'gpt-6-luna')?.efforts_supported).toBe('low|medium|high|xhigh|max')
  expect(rows.find((x) => x.model === 'gpt-6.2-sol')?.efforts_supported).toBe('low|medium|high|xhigh|max|ultra')
  const plain = rows.find((x) => x.model === 'gpt-plain')
  expect(plain).toMatchObject({ status: 'trial' })
  expect(plain?.efforts_supported ?? '').toBe('')
  const run = await sb.fanout(runArgs(sb, ['--harness', 'codex', '--model', 'gpt-6-luna', '--effort', 'max']))
  expect(run.stdout).toMatch(/^DRYRUN codex\/gpt-6-luna effort=max /m)
}, 60000)

test('agy discovery takes the level suffix of each model id', async () => {
  const sb = sandbox().at(BASE)
  sb.catalog(
    sb.fixtureCatalog() +
      'agy,gemini-4-hydrogen,medium|xhigh,1,subscription,,,,,0,any,active,gemini-4-hydrogen,,,,,\n' +
      'agy,gemini-3.8-flash,low,1,subscription,,,,,0,any,active,gemini-3.8-flash,,,,,\n'
  )
  sb.bin(
    'agy',
    '#!/bin/sh\n' +
      'echo "Fetching available models..."\n' +
      'printf "gemini-4-hydrogen-high\\tGemini 4 Hydrogen (High)\\n"\n' +
      'printf "gemini-4-hydrogen-xhigh\\tGemini 4 Hydrogen (XHigh)\\n"\n' +
      'printf "gemini-4-hydrogen-medium\\tGemini 4 Hydrogen (Medium)\\n"\n' +
      'printf "gemini-4-hydrogen-low\\tGemini 4 Hydrogen (Low)\\n"\n' +
      'printf "gemini-pro-orchestrator\\tOrchestrator (Carbon)\\n"\n' +
      'printf "gemini-3.8-flash-high\\tGemini 3.8 Flash (High)\\n"\n' +
      'printf "gemini-3.8-flash-medium\\tGemini 3.8 Flash (Medium)\\n"\n' +
      'printf "gemini-3.8-flash-low\\tGemini 3.8 Flash (Low)\\n"\n'
  )
  const r = await sb.fanout(['upkeep', '--only', 'discover'])
  expect(r.code).toBe(0)
  const rows = autoRows(sb)
  expect(rows.find((x) => x.model === 'gemini-4-hydrogen')?.efforts_supported).toBe('low|medium|high|xhigh')
  expect(rows.find((x) => x.model === 'gemini-3.8-flash')?.efforts_supported).toBe('low|medium|high')
  expect(rows.find((x) => x.model === 'gemini-pro-orchestrator')?.efforts_supported ?? '').toBe('')
}, 60000)
