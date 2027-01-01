import { test, expect } from 'bun:test'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { sandbox } from './helpers/sandbox'
import { headroom, parseAgyUsage, parseClaudeUsage, parseCodexLimits } from '../src/usage'

const NOW = Date.parse('2026-12-16T00:00:00Z')

const CLAUDE = `You are currently using your subscription to power your Claude Code usage

Current session: 12% used · resets 5am (Asia/Singapore)
Current week (all models): 41% used · day 3 of 7 · resets Dec 22, 2pm (Asia/Singapore)
Current week (Fable): 7% used · resets Dec 22, 2pm (Asia/Singapore)

Last 24h · 33 requests
  100%  Run fewer sessions at once`

test('the Claude, AGY and Codex formats parse to what is left', () => {
  expect(parseClaudeUsage(CLAUDE)).toEqual([
    { label: '5h', leftPct: 88, resets: '5am' },
    { label: 'week', leftPct: 59, resets: 'Dec 22, 2pm' },
    { label: 'week Fable', leftPct: 93, resets: 'Dec 22, 2pm' }
  ])
  expect(
    parseAgyUsage(
      'Gemini Models\tWeekly Limit Remaining\t80%\t2026-12-22T07:53:02Z\nClaude and GPT models\tFive Hour Limit Remaining\t100%\t\n'
    )
  ).toEqual([
    { label: 'week', leftPct: 80, resets: '2026-12-22T07:53:02Z' },
    { label: '5h Claude/GPT', leftPct: 100 }
  ])
  expect(
    parseCodexLimits({
      rateLimits: {
        primary: { usedPercent: 7, windowDurationMins: 300, resetsAt: 1797371018 },
        secondary: { usedPercent: 74, windowDurationMins: 10080, resetsAt: 1797664642 }
      }
    }).map((m) => [m.label, m.leftPct])
  ).toEqual([
    ['5h', 93],
    ['week', 26]
  ])
  expect(parseClaudeUsage('Usage: 0 input, 0 output')).toEqual([])
  expect(parseCodexLimits(undefined)).toEqual([])
})

test('headroom is the tightest whole-account window', () => {
  const meters = [
    { label: '5h', leftPct: 90 },
    { label: 'week', leftPct: 30 },
    { label: 'week Fable', leftPct: 2 }
  ]
  expect(headroom({ id: 'x', kind: 'subscription', meters })).toBe(30)
})

function world(keyStatus: number) {
  const sb = sandbox().at('2026-12-16T00:00:00Z')
  const server = Bun.serve({
    port: 0,
    fetch: () =>
      keyStatus === 200
        ? Response.json({ data: { usage_monthly: 1.5, limit_remaining: 8.5 } })
        : Response.json({ error: { message: 'User not found.' } }, { status: keyStatus })
  })
  const dir = join(sb.home, 'proxy')
  mkdirSync(dir, { recursive: true })
  writeFileSync(
    join(dir, 'config.yaml'),
    `port: 8317\napi-keys: ["local"]\nopenai-compatibility:\n  - name: openrouter\n    base-url: https://openrouter.ai/api/v1\n    api-key-entries:\n      - api-key: sk-or-SECRET\n    models: []\n`
  )
  sb.bin('claude', `#!/bin/sh\ncat <<'X'\n${CLAUDE}\nX\n`)
  sb.bin('agy', `#!/bin/sh\nprintf 'Gemini Models\\tWeekly Limit Remaining\\t80%%\\t2026-12-22T07:53:02Z\\n'\n`)
  sb.bin(
    'codex',
    `#!/bin/sh\nwhile read -r l; do case "$l" in *rateLimits*) echo '{"id":2,"result":{"rateLimits":{"secondary":{"usedPercent":74,"windowDurationMins":10080,"resetsAt":1797664642}}}}';; esac; done\n`
  )
  const env = { FANOUT_PROXY_DIR: dir, FANOUT_OPENROUTER_API: `http://127.0.0.1:${server.port}` }
  return { sb, env, stop: () => server.stop(true) }
}

test('the board lists every account, ranks subscriptions and never prints a key', async () => {
  const w = world(200)
  try {
    w.sb.seed([
      { ts: '2026-12-10T00:00:00.000Z', event: 'job_end', harness: 'meta', cost_usd: 3 },
      { ts: '2026-11-20T00:00:00.000Z', event: 'job_end', harness: 'meta', cost_usd: 100 }
    ])
    const r = await w.sb.fanout(['usage'], { env: w.env })
    expect(r.code).toBe(0)
    expect(r.stdout).toMatch(/AGY [^]*80%[^]*Claude [^]*59%[^]*Codex [^]*26%/)
    expect(r.stdout).toMatch(/OpenRouter\s+\$1\.50\s+\$8\.50/)
    expect(r.stdout).toMatch(/Meta\s+\$3\.00\s+–/)
    expect(r.stdout).toContain('quota --credit meta=<usd>')
    expect(r.stdout + r.stderr).not.toContain('SECRET')
    expect(existsSync(join(w.sb.home, 'usage', '2026-12.jsonl'))).toBe(true)
    expect(readFileSync(join(w.sb.home, 'usage', '2026-12.jsonl'), 'utf8')).not.toContain('SECRET')
  } finally {
    w.stop()
  }
}, 30000)

test('a refused OpenRouter key is named as the problem', async () => {
  const w = world(401)
  try {
    const r = await w.sb.fanout(['usage'], { env: w.env })
    expect(r.stdout).toContain('key refused (401)')
  } finally {
    w.stop()
  }
}, 30000)

test('a CLI that cannot start is reported and the other accounts still show', async () => {
  const w = world(200)
  try {
    w.sb.bin('codex', 'not a program')
    const r = await w.sb.fanout(['usage'], { env: w.env })
    expect(r.code).toBe(0)
    expect(r.stdout).toMatch(/Codex\s+(codex did not start|no quota shown)/)
    expect(r.stdout).toMatch(/AGY [^]*80%[^]*Claude [^]*59%/)
  } finally {
    w.stop()
  }
}, 30000)

test('a typed-in credit is reduced by later spend only', async () => {
  const w = world(200)
  try {
    const set = await w.sb.fanout(['usage', '--credit', 'meta=20'], { env: w.env })
    expect(set.code).toBe(0)
    w.sb.seed([
      { ts: '2026-12-15T00:00:00.000Z', event: 'job_end', harness: 'meta', cost_usd: 4 },
      { ts: '2026-12-16T01:00:00.000Z', event: 'job_end', harness: 'meta', cost_usd: 5 }
    ])
    w.sb.at('2026-12-16T02:00:00Z')
    const r = await w.sb.fanout(['usage'], { env: w.env })
    expect(r.stdout).toMatch(/Meta\s+\$9\.00\s+~\$15\.00/)
    expect((await w.sb.fanout(['usage', '--credit', 'nope=1'], { env: w.env })).code).toBe(2)
  } finally {
    w.stop()
  }
}, 30000)

test('insights compares this period with the one before and counts each response once', async () => {
  const sb = sandbox().at('2026-12-16T00:00:00Z')
  const dir = join(sb.home, '.claude', 'projects', 'p')
  mkdirSync(dir, { recursive: true })
  const turn = (ts: string, id: string, read: number): string =>
    JSON.stringify({
      type: 'assistant',
      timestamp: ts,
      sessionId: ts.slice(0, 10),
      message: { id, model: 'claude-x', usage: { input_tokens: 0, cache_read_input_tokens: read, output_tokens: 10 } }
    })
  writeFileSync(
    join(dir, 'a.jsonl'),
    [
      turn('2026-12-15T00:00:00Z', 'a', 100000),
      turn('2026-12-15T00:00:00Z', 'a', 100000),
      turn('2026-12-15T00:01:00Z', 'b', 900000),
      turn('2026-12-05T00:00:00Z', 'c', 50000),
      turn('2026-12-05T00:01:00Z', 'd', 50000)
    ].join('\n') + '\n'
  )
  const r = await sb.fanout(['insights'], { env: { CLAUDE_CONFIG_DIR: undefined } })
  expect(r.code).toBe(0)
  expect(r.stdout).toMatch(/tokens read\s+1\.0M\s+100k/)
  expect(r.stdout).toMatch(/share read above 400k context\s+90%\s+0%|share read above 400k context\s+90%\s+-/)
}, 60000)

test('an unmeasured job makes spend and remaining credit unknown only on its account', async () => {
  const w = world(200)
  try {
    await w.sb.fanout(['usage', '--credit', 'anthropic-api=20'], { env: w.env })
    w.sb.seed([
      {
        ts: '2026-12-16T00:00:00.000Z',
        event: 'job_end',
        harness: 'omp',
        model: 'claude-haiku',
        cost_source: 'unknown'
      },
      { ts: '2026-12-16T00:00:00.000Z', event: 'job_end', harness: 'omp', model: 'gpt-5', cost_usd: 0 }
    ])
    const r = await w.sb.fanout(['usage'], { env: w.env })
    expect(r.stdout).toMatch(/Anthropic API\s+–\s+–/)
    expect(r.stdout).toMatch(/OpenAI API\s+\$0\.00/)
  } finally {
    w.stop()
  }
}, 30000)
