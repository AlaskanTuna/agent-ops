import { expect, test } from 'bun:test'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readlinkSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync
} from 'node:fs'
import { trialStanding } from '../src/state'
import { parse } from 'jsonc-parser'
import { machine, data, settings, secret, config, codex, claude } from './helpers/setup'

const link = '.agents/skills/fanout'
const app = '.local/lib/agent-ops/app/'

test('no terminal, fresh installer marker and invalid config all fail without upkeep', () => {
  const m = machine()
  const before = m.snapshot()
  const r = m.run('setup')
  expect(r.code).toBe(2)
  expect(r.out).toContain('agent-ops setup --yes --json')
  expect(m.run().out).toContain('agent-ops setup')
  expect(m.snapshot()).toEqual(before)
  m.file(data + 'accounts.json', '{}')
  const installed = m.snapshot()
  for (const name of ['run', 'pick', 'upkeep']) {
    const r = m.run(name)
    expect(r.code).toBe(2)
    expect(r.out).toContain('agent-ops setup')
  }
  expect(m.snapshot()).toEqual(installed)
  m.file(config, 'version = 1\n[accounts.bad]\nagent = "' + secret + '"')
  const broken = m.snapshot()
  expect(m.run('setup', '--yes', '--json').out).toContain('use a supported agent')
  expect(m.snapshot()).toEqual(broken)
})

test('plan and apply select only signed-in safe accounts and preserve settings bytes', () => {
  const m = machine()
  m.bin('codex', codex)
  m.bin('claude', claude)
  m.bin('agy', 'echo called >> "$HOME/log"')
  m.bin('opencode', 'echo called >> "$HOME/log"')
  for (const [folder, id] of [
    ['.codex', 'main'],
    ['.codex-2', 'second'],
    ['.codex-copy', 'main']
  ])
    m.file(folder + '/auth.json', JSON.stringify({ tokens: { account_id: id } }))
  m.file('.codex-api/auth.json', JSON.stringify({ OPENAI_API_KEY: secret }))
  m.file('.claude-main-fanout/.credentials.json', '{}')
  m.file('.local/share/opencode/auth.json', '{"opencode":{"type":"api","key":"fixture"}}')
  const old =
    '{\r\n\t// keep this\r\n\t"env" : { "S":"' +
    secret +
    '" },\r\n\t"hooks": { "Stop": [], "UserPromptSubmit":[] }\r\n}'
  m.file(settings, old, 0o640)
  const before = m.snapshot()
  const preview = JSON.parse(m.run('setup', '--json').out)
  expect(preview.accounts).toEqual(['codex', 'codex-2', 'opencode'])
  expect(preview.agents).toEqual(['codex', 'claude', 'agy', 'opencode'])
  expect(preview.messages.join(' ')).toContain('API key')
  expect(m.snapshot()).toEqual(before)
  const r = m.run('setup', '--yes', '--json')
  expect(r.code, r.out).toBe(0)
  expect(JSON.parse(r.out).files).toEqual(preview.files)
  expect(existsSync(m.path('log'))).toBe(false)
  expect(m.read(settings)).toStartWith(old.split('[]')[0])
  expect(m.read(settings)).toEndWith('\r\n}')
  expect(statSync(m.path(settings)).mode & 0o777).toBe(0o640)
  const hooks = parse(m.read(settings)).hooks
  for (const [event, file] of [
    ['Stop', 'stop'],
    ['SessionStart', 'session']
  ])
    expect(hooks[event][0].hooks[0]).toMatchObject({
      command: m.path(app + 'active/fanout-' + file + '-hook'),
      timeout: 5
    })
  for (const dir of [link, '.claude/skills/fanout']) expect(readlinkSync(m.path(dir))).toBe(m.path(app + 'skill'))
  const [backup] = readdirSync(m.path(data + 'backups'))
  expect(m.read(data + 'backups/' + backup)).toBe(old)
  const after = m.snapshot()
  expect(m.run('setup', '--yes').code).toBe(0)
  expect(m.snapshot()).toEqual(after)
})

test('no models probe, no missing agents, no history overwrite', () => {
  const m = machine()
  m.bin('opencode', 'exit 0')
  m.bin('claude', 'echo \'{"loggedIn":false}\'')
  const r = m.run('setup', '--json')
  expect(r.out).toContain('opencode auth login')
  expect(r.out).toContain('claude auth login')
  expect(r.out).not.toContain('codex')
  expect(JSON.parse(r.out).accounts).toEqual([])
  m.file(data + 'events/2026-12.jsonl', '{"event":"job_start"}\n')
  const before = m.snapshot()
  expect(m.run('setup', '--yes').out).toContain('agent-ops account adopt')
  expect(m.snapshot()).toEqual(before)
})

for (const [name, text] of [
  ['syntax', '{"hooks":'],
  ['duplicate', '{"hooks":{},"hooks":{}}'],
  ['duplicate event', '{"hooks":{"Stop":[],"Stop":[]}}'],
  ['wrong group', '{"hooks":{"SessionStart":[{}]}}'],
  ['wrong type', '{"hooks":{"Stop":{}}}']
])
  test('settings conflict ' + name + ' stops automatic setup', () => {
    const m = machine()
    m.bin('codex', codex)
    m.bin('claude', claude)
    m.file(settings, text)
    const before = m.snapshot()
    const r = m.run('setup', '--yes', '--json')
    expect(r.code).toBe(2)
    expect(r.out).toContain('fanout-session-hook')
    expect(m.snapshot()).toEqual(before)
  })

test('working old links and commands stay, only the missing command is added', () => {
  const m = machine()
  m.bin('codex', codex)
  m.bin('claude', claude)
  const old = m.path('.local/lib/agent-ops/fanout/current')
  mkdirSync(m.path('.agents/skills'), { recursive: true })
  symlinkSync(old + '/skill', m.path(link))
  const group = { hooks: [{ type: 'command', command: old + '/fanout-stop-hook' }] }
  m.file(settings, JSON.stringify({ hooks: { Stop: [group] } }))
  expect(m.run('setup', '--yes').code).toBe(0)
  expect(readlinkSync(m.path(link))).toBe(old + '/skill')
  expect(JSON.parse(m.read(settings)).hooks.Stop).toEqual([group])
  expect(JSON.parse(m.read(settings)).hooks.SessionStart).toHaveLength(1)
})

for (const kind of ['folder', 'link', 'file'])
  test('keep an unrelated ' + kind, () => {
    const m = machine()
    m.bin('codex', codex)
    mkdirSync(m.path('.agents/skills'), { recursive: true })
    if (kind === 'folder') mkdirSync(m.path(link))
    else if (kind === 'link') symlinkSync('other', m.path(link))
    else m.file(link, secret)
    const before = m.snapshot()
    expect(m.run('setup', '--yes').code).toBe(2)
    expect(m.snapshot()).toEqual(before)
  })

test('stalled checks run concurrently and time out without creating data', () => {
  const m = machine()
  for (const agent of ['codex', 'claude']) m.bin(agent, 'exec /bin/sleep 15')
  m.file('.codex-2/auth.json', '{}')
  const before = m.snapshot()
  const start = performance.now()
  const result = m.run('setup', '--json')
  expect(result.code).toBe(0)
  expect(performance.now() - start).toBeGreaterThanOrEqual(7900)
  expect(performance.now() - start).toBeLessThan(11000)
  expect(result.out).toContain('did not answer')
  expect(result.out).toContain('agent-ops setup')
  expect(result.out).not.toContain('not signed in')
  expect(m.snapshot()).toEqual(before)
}, 13000)

test('pending setup alone blocks built-in routing', () => {
  const m = machine()
  m.file(data + 'setup-pending.json', '{}')
  const before = m.snapshot()
  for (const cmd of ['run', 'pick', 'upkeep']) {
    const r = m.run(cmd)
    expect(r.out).toContain('agent-ops setup')
    expect(r.code).toBe(2)
  }
  expect(m.snapshot()).toEqual(before)
})

test('missing config with recorded logins starts fresh and preserves names', () => {
  const m = machine()
  m.bin('codex', codex)
  m.file(data + 'accounts.json', JSON.stringify({ work: { agent: 'codex', home: '~/.codex-work' } }))
  m.file(data + 'events/2026-12.jsonl', '{"event":"job_start"}\n')
  for (const args of [['run'], ['account', 'list'], ['account', 'add', 'agy']]) {
    const r = m.run(...args)
    expect(r.code).toBe(2)
    expect(r.out).toContain('agent-ops setup')
  }
  const before = m.snapshot()
  expect(JSON.parse(m.run('setup', '--json').out).accounts).toEqual(['codex'])
  expect(m.snapshot()).toEqual(before)
  expect(m.run('setup', '--yes').code).toBe(0)
  expect(JSON.parse(m.read(data + 'accounts.json')).work.retired).toBe(true)
  expect(m.read(config)).not.toContain('paid')
  expect(m.run('account', 'add', 'claude', '--id', 'work').code).toBe(2)
})

test('OpenCode can take free work after unattended setup only when daily tests are off', () => {
  const m = machine()
  m.bin('opencode', 'exit 0')
  m.file('.local/share/opencode/auth.json', '{"opencode":{"key":"fixture"}}')
  m.file('brief', 'Summarize a file.')
  expect(m.run('setup', '--yes').code).toBe(0)
  const pick = () => m.run('pick', '--public', '--no-paid', '--brief', 'brief', '--kind', 'summarize')
  const r = pick()
  expect(r.code, r.out).toBe(0)
  expect(r.out).toContain('opencode')
  m.file(config, m.read(config).replace('version = 1', 'version = 1\nmodel_tests = true'))
  expect(pick().out).toContain('no eligible candidate')
})

test('setup reaps a dead job and still refuses a live one', () => {
  const m = machine()
  m.bin('codex', codex)
  const lease = data + 'run/job.lease'
  m.file(lease, JSON.stringify({ pid: process.pid, startTicks: 0 }))
  expect(m.run('setup', '--yes').out).toContain('A job is running')
  m.file(lease, JSON.stringify({ pid: 99999999, startTicks: 0 }))
  expect(m.run('setup', '--yes').code).toBe(0)
  expect(existsSync(m.path(lease))).toBe(false)
})

test('shared skill folders install once on the first run', () => {
  const m = machine()
  m.bin('codex', codex)
  m.bin('claude', claude)
  mkdirSync(m.path('.agents/skills'), { recursive: true })
  symlinkSync(m.path('.agents/skills'), m.path('.claude/skills'))
  const r = m.run('setup', '--yes')
  expect(r.code, r.out).toBe(0)
  expect(readlinkSync(m.path(link))).toBe(m.path(app + 'skill'))
})

test('linked settings require both hooks and are never replaced', () => {
  const m = machine()
  m.bin('codex', codex)
  m.bin('claude', claude)
  m.file('.claude/shared', '{}')
  symlinkSync('shared', m.path(settings))
  const before = m.snapshot()
  expect(m.run('setup', '--yes').code).toBe(2)
  expect(m.snapshot()).toEqual(before)
  const hook = (name: string) => [{ hooks: [{ type: 'command', command: 'fanout-' + name + '-hook' }] }]
  const text = JSON.stringify({ hooks: { Stop: hook('stop'), SessionStart: hook('session') } })
  m.file('.claude/shared', text)
  expect(m.run('setup', '--yes').code).toBe(0)
  expect(readlinkSync(m.path(settings))).toBe('shared')
  expect(m.read(settings)).toBe(text)
  expect(existsSync(m.path(data + 'backups'))).toBe(false)
})

test('a short disk write never installs a partial settings backup', () => {
  const m = machine()
  m.bin('codex', codex)
  m.bin('claude', claude)
  const old = JSON.stringify({ padding: 'a'.repeat(65536) })
  m.file(settings, old)
  const r = Bun.spawnSync(
    ['/bin/bash', '-c', 'trap "" XFSZ; ulimit -f 16; exec "$@"', 'setup', ...m.cli, 'setup', '--yes', '--json'],
    { env: m.env, cwd: m.home }
  )
  expect(r.exitCode).toBe(2)
  expect(m.read(settings)).toBe(old)
  expect(readdirSync(m.path(data + 'backups')).filter((f) => f.endsWith('.json'))).toEqual([])
})

for (const cmd of [
  ['setup', '--yes'],
  ['account', 'add', 'agy']
])
  test(cmd[0] + ' lock removes only abandoned secrets temporaries', () => {
    const m = machine()
    m.bin('codex', codex)
    m.file(data + 'accounts.json', '{}')
    const path = '.config/agent-ops/secrets.env.'
    const keep = [process.pid + '.tmp', '99999999.tmp.old', 'foo.tmp', '099999999.tmp', '0.tmp', '9999999999.tmp']
    for (const suffix of [...keep, '99999999.tmp']) m.file(path + suffix, secret)
    const before = m.snapshot()
    expect(m.run('setup', '--json').code).toBe(0)
    expect(m.snapshot()).toEqual(before)
    expect(m.run(...cmd).code).toBe(0)
    expect(existsSync(m.path(path + '99999999.tmp'))).toBe(false)
    for (const suffix of keep) expect(m.read(path + suffix)).toBe(secret)
  })

for (const name of ['skill/SKILL.md', 'active/fanout-session-hook', 'active/fanout-stop-hook'])
  test('incomplete install without ' + name + ' refuses setup', () => {
    const m = machine()
    m.bin('codex', codex)
    m.bin('claude', claude)
    unlinkSync(m.path(app + name))
    const before = m.snapshot()
    const r = m.run('setup', '--yes')
    expect(r.code).toBe(2)
    expect(r.out).toContain('install.sh')
    expect(m.snapshot()).toEqual(before)
  })

test('keyring login is skipped with file store instructions even for ChatGPT', () => {
  const m = machine()
  m.bin('codex', codex)
  m.file('.codex/config.toml', 'cli_auth_credentials_store = "keyring"')
  const r = JSON.parse(m.run('setup', '--json').out)
  expect(r.accounts).toEqual([])
  const message = r.messages.join(' ')
  expect(message).toContain('cannot see')
  expect(message).toContain('cli_auth_credentials_store = "file"')
  expect(message).toContain('codex login')
  expect(message).not.toMatch(/API key|not signed in/)
})

test('status checks use the usage environment and omit the default Claude folder', () => {
  const m = machine()
  m.env.ANTHROPIC_API_KEY = secret
  m.env.OPENAI_API_KEY = secret
  const clean = '[ -z "$ANTHROPIC_API_KEY$OPENAI_API_KEY" ] || exit 1\n'
  m.bin('codex', clean + codex)
  m.bin('claude', clean + '[ -z "$CLAUDE_CONFIG_DIR" ] && echo \'{"loggedIn":true}\'')
  const r = JSON.parse(m.run('setup', '--json').out)
  expect(r.accounts).toEqual(['codex'])
  expect(r.messages).toEqual([])
})

test('custom main folders drive sign-in, hooks and skill paths', () => {
  const m = machine()
  m.env.CODEX_HOME = m.path('login/codex')
  m.env.CLAUDE_CONFIG_DIR = m.path('.claude-personal')
  m.file('login/codex/auth.json', '{}')
  m.file('.claude-personal/settings.json', '{}')
  m.file('.claude-personal/.credentials.json', '{}')
  m.bin('codex', '[ "$CODEX_HOME" = "$HOME/login/codex" ] || exit 1\n' + codex)
  m.bin('claude', '[ "$CLAUDE_CONFIG_DIR" = "$HOME/.claude-personal" ] && echo \'{"loggedIn":true}\'')
  const r = m.run('setup', '--yes', '--json')
  expect(r.code, r.out).toBe(0)
  expect(JSON.parse(r.out).messages).toEqual([])
  expect(m.read(config)).toContain('home = "~/login/codex"')
  expect(m.read('.claude-personal/settings.json')).toContain('fanout-session-hook')
  expect(readlinkSync(m.path('.claude-personal/skills/fanout'))).toBe(m.path(app + 'skill'))
  expect(existsSync(m.path('.claude/settings.json'))).toBe(false)
  expect(existsSync(m.path('.claude/skills'))).toBe(false)
})

for (const [key, rest] of [
  ['CODEX_HOME', 'opencode'],
  ['CLAUDE_CONFIG_DIR', 'codex']
])
  test(key + ' outside home skips only that agent', () => {
    const m = machine()
    m.bin(rest, rest === 'codex' ? codex : 'exit 1')
    if (rest === 'opencode') m.file('.local/share/opencode/auth.json', '{"opencode":{"key":"hidden"}}')
    m.bin(rest === 'codex' ? 'claude' : 'codex', 'echo used >> "$HOME/asked"')
    m.env[key] = m.box
    const r = m.run('setup', '--yes')
    expect(r.code, r.out).toBe(0)
    expect(r.out).toContain(key)
    expect(r.out).toContain('was skipped')
    expect(m.read(config)).toContain('agent = "' + rest + '"')
    expect(existsSync(m.path('asked'))).toBe(false)
  })

test('an explicit keyring store takes precedence over an old auth file', () => {
  const m = machine()
  m.bin('codex', codex)
  m.file('.codex/config.toml', 'cli_auth_credentials_store = "keyring"')
  m.file('.codex/auth.json', '{"tokens":{"account_id":"old"}}')
  const r = m.run('setup', '--yes', '--json')
  expect(r.code).toBe(2)
  expect(r.out).toContain('cannot see')
})

test('a Claude folder without a login is never asked, because Claude would write into it', () => {
  const m = machine()
  m.bin('codex', codex)
  m.bin('claude', 'echo used >> "$HOME/asked"\necho \'{"loggedIn":true}\'')
  rmSync(m.path('.claude/.credentials.json'))
  m.file('.claude-empty/notes', '')
  const before = m.snapshot()
  const r = JSON.parse(m.run('setup', '--json').out)
  expect(r.accounts).toEqual(['codex'])
  expect(r.messages.join()).toContain('claude auth login')
  expect(m.snapshot()).toEqual(before)
})

test('a login folder that moved after a stopped setup offers a restart', () => {
  const m = machine()
  m.bin('codex', codex)
  const note = m.path(data + 'setup-pending.json')
  m.file('.codex/auth.json', '{"tokens":{"account_id":"one"}}')
  m.file('.codex-2/auth.json', '{"tokens":{"account_id":"two"}}')
  // Stop right after the note: the first write meets a read-only folder.
  mkdirSync(m.path('.agents'), { mode: 0o500 })
  expect(m.run('setup', '--yes').code).toBe(2)
  expect(existsSync(note)).toBe(true)
  chmodSync(m.path('.agents'), 0o700)
  renameSync(m.path('.codex-2'), m.path('.gone'))
  const stuck = m.run('setup', '--yes')
  expect(stuck.code).toBe(2)
  expect(stuck.out).toContain('--restart')
  expect(m.run('account', 'add', 'codex').out).toContain('Run agent-ops setup first')
  expect(existsSync(m.path(config))).toBe(false)
  const fresh = m.run('setup', '--yes', '--restart')
  expect(fresh.code, fresh.out).toBe(0)
  expect(m.read(config)).not.toContain('codex-2')
})

test('a removed OpenCode login of another kind does not block a new one', () => {
  const m = machine()
  m.bin('opencode', 'exit 1')
  m.file('.local/share/opencode/auth.json', '{"opencode":{"key":"hidden"}}')
  m.file(data + 'accounts.json', JSON.stringify({ opencode: { agent: 'opencode', home: '~/elsewhere' } }))
  const r = m.run('setup', '--yes')
  expect(r.code, r.out).toBe(0)
  expect(m.read(config)).toContain('[accounts.opencode-2]')
})

test('an abandoned copy of a secrets file elsewhere is removed, other files stay', () => {
  const m = machine()
  m.bin('codex', codex)
  m.env.FANOUT_SECRETS = m.path('keys/mine.env')
  const dead = Bun.spawnSync(['true']).pid
  m.file('keys/mine.env', '')
  m.file(`keys/mine.env.${dead}.tmp`, 'x')
  for (const keep of ['mine.env.old.tmp', `other.env.${dead}.tmp`, `mine.env.${process.pid}.tmp`])
    m.file('keys/' + keep, 'x')
  expect(m.run('setup', '--yes').code).toBe(0)
  expect(readdirSync(m.path('keys')).sort()).toEqual(
    ['mine.env', 'mine.env.old.tmp', `mine.env.${process.pid}.tmp`, `other.env.${dead}.tmp`].sort()
  )
})

test('doctor looks where setup put the hooks and the skill', () => {
  const m = machine()
  m.env.CLAUDE_CONFIG_DIR = m.path('.claude-personal')
  m.file('.claude-personal/.credentials.json', '{}')
  m.bin('codex', codex)
  m.bin('claude', 'echo \'{"loggedIn":true}\'')
  expect(m.run('setup', '--yes').code).toBe(0)
  const { out } = m.run('doctor')
  expect(out).toContain('PASS hooks')
  expect(out).not.toMatch(/WARN skill.*claude/)
})

test('a free model that failed this week stays hidden when daily tests are off', () => {
  const learned = (result: string) =>
    ({
      gone: new Set(),
      firstUse: new Map(),
      judged: new Map(),
      smoke: new Map([['opencode/x', { result, ts: 1000 }]])
    }) as never
  const row = { harness: 'opencode', model: 'x', billing: 'free' } as never
  expect(trialStanding(row, learned('fail'), 2000)).toBe('hidden')
  expect(trialStanding(row, learned('pass'), 2000)).toBe('trial-last')
})
