import { expect, test } from 'bun:test'
import { readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { agents, type Agent } from '../src/accounts'
import type { Outcome } from '../src/adapters/types'
import { machine } from './helpers/accounts'

interface Fixture {
  bin: string
  model: string
  folder: string
  credential?: string
  success: string
  failures: [string, Outcome, number?][]
}
const read = (name: string) => readFileSync(join(import.meta.dir, 'fixtures', name), 'utf8')
const message = (name: string) => read(name + '.txt')
const proxy = {
  bin: 'claude',
  folder: 'CLAUDE_CONFIG_DIR',
  credential: 'ANTHROPIC_AUTH_TOKEN',
  success: message('meta/ok')
}
const fixtures: Record<Agent, Fixture> = {
  codex: {
    bin: 'codex',
    model: 'orbit',
    folder: 'CODEX_HOME',
    success: message('codex/ok'),
    failures: [
      [message('codex/usage-limit'), 'quota_exhausted'],
      [message('codex/error-event'), 'worker_error', 0]
    ]
  },
  agy: {
    bin: 'agy',
    model: 'arc',
    folder: 'HOME',
    success: message('agy/ok'),
    failures: [
      [message('agy/invalid-model'), 'model_unavailable'],
      [message('agy/timeout'), 'timeout', 0]
    ]
  },
  opencode: {
    bin: 'opencode',
    folder: 'XDG_DATA_HOME',
    model: 'opencode/test-free',
    success: 'done',
    failures: [
      [message('opencode/funds'), 'credits_exhausted'],
      [message('opencode/deprecated'), 'model_unavailable'],
      [message('opencode/go-required'), 'auth_error'],
      [message('opencode/rejected'), 'worker_error', 0]
    ]
  },
  claude: {
    ...proxy,
    model: 'sonnet',
    credential: 'CLAUDE_CODE_OAUTH_TOKEN',
    success: message('claude2/ok'),
    failures: [[message('claude2/usage-limit'), 'quota_exhausted']]
  },
  meta: {
    ...proxy,
    model: 'muse-test',
    failures: [
      [message('meta/401'), 'auth_error'],
      [message('meta/402'), 'credits_exhausted'],
      [message('meta/429'), 'rate_limited'],
      [message('meta/max-turns'), 'job_error']
    ]
  },
  river: {
    ...proxy,
    model: 'flow',
    failures: [
      [message('proxy/river-402'), 'credits_exhausted'],
      [message('proxy/river-concurrency'), 'rate_limited']
    ]
  },
  'openrouter-fanout': { ...proxy, model: 'route', failures: [[message('proxy/auth-unavailable'), 'auth_error']] },
  modelscope: {
    ...proxy,
    model: 'scope',
    failures: [
      ['Magicubes quota exhausted', 'quota_exhausted'],
      [message('meta/429'), 'rate_limited']
    ]
  },
  omp: {
    bin: 'omp',
    model: 'claude-haiku-5-5',
    folder: 'PI_CODING_AGENT_DIR',
    credential: 'ANTHROPIC_API_KEY',
    success: JSON.stringify({
      type: 'message_end',
      message: { role: 'assistant', usage: { input: 20, output: 10, cost: { total: 0.02 } } }
    }),
    failures: [
      ['Error: 400 Your credit balance is too low', 'credits_exhausted'],
      ['invalid_api_key', 'auth_error'],
      ['rate_limit_error', 'rate_limited']
    ]
  }
}

for (const agent of agents) {
  test(`${agent} adapter contract`, async () => {
    const f = fixtures[agent]
    expect(f).toBeDefined()
    const failures = [...f.failures]
    const mined = join(import.meta.dir, 'fixtures/mined', agent, 'index.json')
    if (await Bun.file(mined).exists()) {
      for (const row of await Bun.file(mined).json())
        if (row.outcome && row.outcome !== 'harmless')
          failures.push([read('mined/' + agent + '/' + row.file), row.outcome])
    }
    const { sb, folder, configure, run, pick } = machine()
    const proxied = ['modelscope', 'river', 'openrouter-fanout'].includes(agent)
    const ids = agent === 'agy' ? ['green'] : ['blue', 'green', ...failures.slice(1).map((_, i) => 'alternate' + i)]
    const servers = (proxied ? ids : []).map(() =>
      Bun.serve({
        hostname: '127.0.0.1',
        port: 0,
        fetch: () => Response.json({ data: [{ id: f.model, owned_by: agent }] })
      })
    )
    try {
      const marker = 'fixture-' + crypto.randomUUID()
      const billing =
        agent === 'modelscope'
          ? 'per_call'
          : ['meta', 'river', 'openrouter-fanout', 'omp'].includes(agent)
            ? 'paid'
            : 'subscription'
      const token = ['meta', 'claude', 'omp'].includes(agent)
      configure(
        'version = 1\nsecrets = "~/keys"\n' +
          ids
            .map((id, i) => {
              const path = folder(id)
              if (proxied)
                writeFileSync(
                  join(path, 'config.yaml'),
                  `port: ${servers[i].port}
api-keys: ["${marker}-${id}"]
providers:
  - name: ${agent === 'openrouter-fanout' ? 'openrouter' : agent}
    baseUrl: https://api-inference.modelscope.ai/v1
    api-keys: ["placeholder"]
    models:
      - name: ${f.model}
`
                )
              return (
                `[accounts.${id}]\nagent = "${agent}"\npaid = true\nhome = "~/${id}"\n` +
                (token ? `token = "VAR_${id.toUpperCase()}"\n` : '')
              )
            })
            .join('')
      )
      writeFileSync(join(sb.home, 'keys'), ids.map((id) => `VAR_${id.toUpperCase()}=${marker}-${id}`).join('\n'))
      sb.catalog(
        'harness,model,tier,billing,status,price_in,price_out,price_call\n' +
          ids.map((id) => `${id},${f.model},1,${billing},active,1,2,1\n`).join('')
      )
      const key = (id: string) => id + '/' + f.model
      const missing = await run(key('green'))
      expect(missing.stdout + missing.stderr).toContain('not found on PATH')
      expect(sb.ledger().some((e) => e.event === 'job_start')).toBe(false)
      // A missing binary cools the account for 15 minutes.
      sb.at(new Date(Date.now() + 3600000).toISOString())
      const calls = join(sb.home, 'calls')
      async function replay(id: string, output: string, exit: number, outcome: Outcome) {
        const credential = f.credential ? '$' + f.credential : ''
        sb.bin(
          f.bin,
          `#!/bin/sh
echo "$${f.folder}|$*" >> "${calls}"
${
  credential
    ? `[ "${credential}" = "${marker}-${id}" ] || exit 99
echo "${credential}" >&2`
    : ''
}
/bin/cat <<'OUTPUT'
${output}
OUTPUT
exit ${exit}\n`
        )
        const count = sb.ledger().length
        const r = await run(key(id))
        expect(r.stdout + r.stderr).not.toContain(marker)
        const end = sb
          .ledger()
          .slice(count)
          .filter((e) => e.event === 'job_end')
          .at(-1)
        expect(end).toMatchObject({ v: 1, harness: id, agent, outcome })
        if (!output.includes('modelUsage') && !output.includes('usage":')) expect(end?.tokens_in).toBeUndefined()
        if (outcome === 'ok' && output === 'done' && billing === 'paid') {
          expect(end?.cost_usd).toBeUndefined()
          expect(r.stdout).toContain('actual unknown')
        }
      }
      if (agent === 'agy') {
        // AGY has just one keyring login. Let its cooldown expire between recordings.
        for (const [i, [failure, outcome, code = 1]] of failures.entries()) {
          await replay('green', failure, code, outcome)
          sb.at(new Date(Date.now() + (i + 1) * 86400000).toISOString())
        }
      } else {
        const [first, expected, exit = 1] = failures[0]
        await replay('blue', first, exit, expected)
        const list = await pick()
        expect(list.stdout).not.toContain(key('blue'))
        expect(list.stdout).toContain(key('green'))
      }
      await replay('green', f.success, 0, 'ok')
      const lines = readFileSync(calls, 'utf8').trim().split('\n')
      if (agent !== 'agy') expect(lines[0].split('|')[0]).not.toBe(lines[1].split('|')[0])
      expect(lines.join('')).not.toContain(marker)
      for (const [i, [failure, outcome, code = 1]] of (agent === 'agy' ? [] : failures.slice(1)).entries())
        await replay('alternate' + i, failure, code, outcome)
      await replay('green', agent === 'modelscope' ? f.success : 'done', 0, 'ok')
      expect(JSON.stringify(sb.ledger())).not.toContain(marker)
      const incidents = await sb.fanout(['incident', 'list', '--all'])
      expect(incidents.code).toBe(0)
      expect(incidents.stdout + incidents.stderr).not.toContain(marker)
      const logs = join(sb.home, 'logs')
      for (const name of readdirSync(logs)) expect(readFileSync(join(logs, name), 'utf8')).not.toContain(marker)
    } finally {
      for (const server of servers) server.stop(true)
    }
  }, 30000)
}
