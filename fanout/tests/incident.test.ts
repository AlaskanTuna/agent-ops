import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { test, expect } from 'bun:test'
import { join } from 'node:path'
import { sandbox } from './helpers/sandbox'

const BASE = '2026-11-19T01:00:00Z'

function runArgs(sb: ReturnType<typeof sandbox>): string[] {
  return [
    'run',
    '--brief',
    sb.brief('Rename foo in a.txt to bar, nothing else.'),
    '--dir',
    sb.repo,
    '--kind',
    'transcribe'
  ]
}

test('an incident is added, listed, shown with its chain, and resolved', async () => {
  const sb = sandbox().at(BASE)
  sb.script({ 'fake/f1-a': ['auth_error'] })
  const run = await sb.fanout([...runArgs(sb), '--model', 'fake/f1-a', '--pin'])
  const job = /FANOUT job=(\w+)/.exec(run.stdout)?.[1] as string
  // A FAILED block tells the agent how to report it.
  expect(run.stdout).toContain(`INCIDENT if this was not expected, record it: fanout incident add --job ${job}`)

  const add = await sb.fanout([
    'incident',
    'add',
    '--job',
    job,
    '--kind',
    'worker',
    '--severity',
    'high',
    '--title',
    'worker refused a tiny rename',
    '--what',
    'auth_error on a one-line brief; the key was api_key=abcd1234efgh5678',
    '--expected',
    'a one-line patch'
  ])
  expect(add.code).toBe(0)
  const id = /INCIDENT (\w+) recorded/.exec(add.stdout)?.[1] as string
  expect(id).toBeTruthy()

  const list = await sb.fanout(['incident', 'list'])
  expect(list.stdout).toMatch(new RegExp(`^${id} .* open high worker job=${job} worker refused a tiny rename$`, 'm'))

  const status = await sb.fanout(['status', '--brief'])
  expect(status.stdout).toContain('INCIDENTS 1 open, latest: worker refused a tiny rename')

  const show = await sb.fanout(['incident', 'show', id])
  expect(show.stdout).toContain('what happened:')
  expect(show.stdout).toContain('api_key=[secret]')
  expect(show.stdout).not.toContain('abcd1234efgh5678')
  expect(show.stdout).toContain('expected:\na one-line patch')
  expect(show.stdout).toMatch(/job_end .*outcome=auth_error/)
  expect(show.stdout).toMatch(/files:\n {2}\S+\.(block|log|err|chain)/)

  const res = await sb.fanout(['incident', 'resolve', id, '--note', 'brief was malformed; fixed the template'])
  expect(res.stdout).toBe(`RESOLVED ${id}\n`)
  expect((await sb.fanout(['incident', 'list'])).stdout).toBe('no open incidents\n')
  expect((await sb.fanout(['incident', 'list', '--all'])).stdout).toContain(`${id} `)
  expect((await sb.fanout(['status', '--brief'])).stdout).not.toContain('INCIDENTS')
  const led = sb.ledger().filter((e) => e.event === 'incident' || e.event === 'incident_resolved')
  expect(led.map((e) => e.event)).toEqual(['incident', 'incident_resolved'])
  // Run from a checkout there is no BUILD stamp to name.
  expect(led[0]?.fanout_build).toBe('source')
}, 60000)

test('a missing login is a setup message, not a crash', async () => {
  const sb = sandbox().at(BASE)
  const r = await sb.fanout(
    [
      'run',
      '--brief',
      sb.brief(),
      '--dir',
      '.',
      '--kind',
      'review',
      '--model',
      'cc/claude-opus-5-6',
      '--pin',
      '--dry-run'
    ],
    {
      noCatalog: true,
      env: { FANOUT_FAKE: undefined, CLAUDE_OAUTH_TOKEN: undefined, FANOUT_SECRETS: join(sb.home, 'missing') }
    }
  )
  expect(r.code).toBe(1)
  expect(r.stderr).toContain('no CLAUDE_OAUTH_TOKEN on file')
  expect(sb.ledger().filter((e) => e.event === 'incident')).toEqual([])
}, 30000)

test('bad input is refused without writing anything', async () => {
  const sb = sandbox().at(BASE)
  expect((await sb.fanout(['incident', 'add', '--title', 'x'])).code).toBe(2)
  expect((await sb.fanout(['incident', 'add', '--title', 'x', '--what', 'y', '--kind', 'nope'])).code).toBe(2)
  expect((await sb.fanout(['incident', 'add', '--title', 'x', '--what', 'y', '--job', 'NOSUCHJOB'])).code).toBe(2)
  expect(sb.ledger().filter((e) => e.event === 'incident')).toHaveLength(0)
}, 30000)

test('status --brief reads release notices and ignores missing or damaged files', () => {
  const home = mkdtempSync(join(tmpdir(), 'notice-'))
  const dir = join(home, '.local/state/agent-ops/release')
  const file = join(dir, 'notice.json')
  const status = () => {
    const result = Bun.spawnSync([process.execPath, join(import.meta.dir, '../src/cli.ts'), 'status', '--brief'], {
      env: { HOME: home, FANOUT_HOME: home, FANOUT_NO_LAZY: '1', FANOUT_NOW: BASE }
    })
    expect(result.exitCode).toBe(0)
    return result.stdout
      .toString()
      .split('\n')
      .filter((line) => /^(RELEASE|DOCS|DEVICE) /.test(line))
  }
  try {
    expect(status()).toEqual([])
    mkdirSync(dir, { recursive: true })
    writeFileSync(file, '{')
    expect(status()).toEqual([])
    writeFileSync(file, JSON.stringify({ docs: 'held: secret in agents/docs/a.md' }))
    expect(status()).toEqual(['DOCS held: secret in agents/docs/a.md'])
    writeFileSync(file, JSON.stringify({ release: 'held', docs: '', devices: ['one', 'two'] }))
    expect(status()).toEqual(['RELEASE held', 'DEVICE one', 'DEVICE two'])
    writeFileSync(
      file,
      JSON.stringify({
        release: 'he\nld\u001b',
        docs: 'a'.repeat(300),
        devices: [null, {}, ...Array(12).fill('one\r\u0085\u2028\u202etwo')]
      })
    )
    const old = new Date('2026-11-16T01:00:00Z')
    utimesSync(file, old, old)
    const lines = status()
    expect(lines[0]).toBe('RELEASE held (3 days old)')
    expect(lines[1].length).toBeLessThanOrEqual(200)
    expect(lines[1]).toEndWith(' (3 days old)')
    expect(lines.slice(2, 12)).toEqual(Array(10).fill('DEVICE onetwo (3 days old)'))
    expect(lines[12]).toBe('RELEASE publisher has not run for 3 days')
    writeFileSync(file, JSON.stringify({ release: '', docs: '', devices: [] }))
    utimesSync(file, old, old)
    expect(status()).toEqual(['RELEASE publisher has not run for 3 days'])
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})
