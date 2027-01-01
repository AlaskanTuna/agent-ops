import { test, expect } from 'bun:test'
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
  symlinkSync,
  unlinkSync,
  utimesSync,
  writeFileSync
} from 'node:fs'
import { join } from 'node:path'
import kinds from '../catalog/kinds.json'
import { readStartTicks } from '../src/exec'
import { machine } from './helpers/accounts'
import { waitFor } from './helpers/sandbox'

const header = 'harness,model,tier,billing,status,efforts,data_class,min_brief_bytes,price_in,price_out\n'
const template = 'codex,orbit,1,subscription,active,medium|high,any\n'
const candidates = (s: string) =>
  s
    .split('\n')
    .filter((l) => l.startsWith('CAND '))
    .map((l) => l.split(' ')[2])
const config = 'version = 1\n'
const login = '[accounts.blue]\nagent = "codex"\nhome = "~/blue"\n'

test('adoption preserves every ranked list and the old bare-model tie', async () => {
  const { sb, folder, file, account, pick } = machine()
  folder('.codex-2')
  sb.catalog(
    header +
      template +
      'codex,halo,2,subscription,active,medium,any\n' +
      'agy,arc,1,subscription,active,low,public-only\n' +
      'meta,flare,2,paid,active,high,any,6000,2,8\n' +
      'claude,claude-opus-5-5,3,subscription,active,high,any\n' +
      'claude2,claude-opus-5-5,3,subscription,active,high,any\n' +
      'claude2,claude-sonnet-5-5,3,subscription,active,high,any\n'
  )
  sb.catalogPrivate(
    'harness,model,tier,efforts\ncodex,*,2,low\ncodex,orbit,1,high\ncodex2,*,2,\ncodex2,halo,1,medium\n'
  )
  sb.seedLearned('catalog.auto.json', [
    {
      rows: ['orbit', 'halo'].map((model) => ({
        harness: 'codex2',
        model,
        tier: 1,
        billing: 'subscription',
        status: 'active'
      }))
    }
  ])
  async function lists() {
    const out: string[] = []
    for (const kind of Object.keys(kinds))
      for (const data of ['--public', '--private'])
        for (const bytes of [60, 7000]) {
          const r = await sb.fanout([
            'pick',
            '--all',
            '--kind',
            kind,
            '--dir',
            sb.repo,
            '--brief',
            sb.brief('inspect', bytes),
            data
          ])
          expect(r.code).toBe(0)
          out.push(r.stdout)
        }
    return out
  }
  const before = await lists()
  expect(candidates(before[0])).toEqual([
    'agy/arc',
    'codex2/halo',
    'codex/orbit',
    'codex/halo',
    'codex2/orbit',
    'claude2/claude-sonnet-5-5',
    'claude2/claude-opus-5-5',
    'claude/claude-opus-5-5'
  ])
  expect(candidates(before[1])).toContain('meta/flare')
  expect(candidates(before[2])).not.toContain('agy/arc')
  expect((await pick('--model', 'claude-opus-5-5')).stdout).toStartWith('PICK harness=claude ')
  const adopted = await account('adopt')
  expect(adopted.code).toBe(0)
  expect(adopted.stdout).not.toContain('OAUTH_TOKEN')
  expect((await account('adopt')).code).not.toBe(0)
  const doc = Bun.TOML.parse(readFileSync(file, 'utf8')) as any
  expect(doc.model_tests).toBe(true)
  expect(doc.secrets).toBe('~/.config/tolong/secrets.env')
  expect(Object.keys(doc.accounts)).toHaveLength(11)
  for (const id of ['meta', 'omp', 'river', 'modelscope', 'openrouter-fanout']) expect(doc.accounts[id].paid).toBe(true)
  for (const f of [file, join(sb.home, 'accounts.json')]) expect(statSync(f).mode & 0o777).toBe(0o600)
  expect(await lists()).toEqual(before)
  expect((await pick('--model', 'claude-opus-5-5')).stdout).toStartWith('PICK harness=claude ')
}, 30000)

test('a third login inherits only listed models and cools independently', async () => {
  const { sb, folder, account, pick, run } = machine()
  folder('.codex-2')
  const third = folder('blue')
  sb.catalog(header + template + 'codex,extra,1,subscription,active,high,any\n')
  sb.bin(
    'codex',
    `#!/bin/sh
case "$1" in
 debug) echo '{"models":[{"slug":"orbit"},{"slug":"codex-auto-review"},{"slug":"gpt-reserve"}]}' ;;
 app-server) while read -r line; do case "$line" in *rateLimits*) echo '{"id":2,"result":{"rateLimits":{"primary":{"usedPercent":30,"windowDurationMins":300}}}}' ;; esac; done ;;
 exec) echo "$CODEX_HOME" > "$HOME/called"
 echo "You've hit your usage limit. Try again at 9:15 PM."
 exit 1 ;;
esac`
  )
  expect((await account('add', 'codex', '--id', 'blue', '--name', 'Blue slot', '--home', '~/blue')).code).toBe(0)
  expect((await sb.fanout(['upkeep', '--only', 'discover'])).code).toBe(0)
  const rows = sb.learned('catalog.auto.json')[0].rows as any[]
  expect(rows.filter((a) => a.harness === 'blue').map((a) => a.model)).toEqual(['orbit'])
  expect(candidates((await pick()).stdout)).toEqual(['codex/orbit', 'codex2/orbit', 'blue/orbit'])
  expect((await run('blue/orbit')).stdout).toContain('quota_exhausted')
  expect(readFileSync(join(sb.home, 'called'), 'utf8').trim()).toBe(third)
  expect(candidates((await pick()).stdout)).toEqual(['codex/orbit', 'codex2/orbit'])
  const usage = await sb.fanout(['usage', '--json'])
  expect(JSON.parse(usage.stdout).find((a: any) => a.id === 'blue')).toMatchObject({
    agent: 'codex',
    name: 'Blue slot',
    meters: [{ label: '5h', leftPct: 70 }]
  })
  expect((await sb.fanout(['usage'])).stdout).toContain('Blue slot')
}, 20000)

test('hand editing binds the login and removal drops only its own comments', async () => {
  const { sb, folder, file, configure, account, pick } = machine()
  folder('blue')
  folder('green')
  sb.catalog(header + template)
  sb.seedLearned('catalog.auto.json', [
    {
      rows: ['blue', 'green'].map((harness) => ({
        harness,
        model: 'orbit',
        tier: 2,
        billing: 'subscription',
        status: 'trial'
      }))
    }
  ])
  const original = config + '# first\n' + login + 'alias = "short" # retained\n'
  configure(original)
  expect(candidates((await pick()).stdout)).toEqual(['blue/orbit'])
  expect((await pick('--model', 'short/orbit')).code).toBe(0)
  expect((await pick('--model', 'constructor/orbit')).code).not.toBe(0)
  expect((await account('add', 'codex', '--id', 'green', '--home', '~/green', '--reserve')).code).toBe(0)
  expect(readFileSync(file, 'utf8')).toStartWith(original)
  expect(candidates((await pick()).stdout)).toEqual(['blue/orbit', 'green/orbit'])
  writeFileSync(join(folder('run'), 'busy.lease'), JSON.stringify({ pid: process.pid }))
  expect((await account('remove', 'blue')).code).not.toBe(0)
  unlinkSync(join(sb.home, 'run/busy.lease'))
  expect((await account('remove', 'blue')).code).toBe(0)
  expect(readFileSync(file, 'utf8')).toContain('# first')
  expect(readFileSync(file, 'utf8')).not.toContain('# retained')
  expect(candidates((await pick()).stdout)).toEqual(['green/orbit'])
  expect((await account('add', 'codex', '--id', 'red', '--alias', 'blue', '--home', '~/blue')).code).not.toBe(0)
  expect((await account('add', 'codex', '--id', 'blue', '--home', '~/blue', '--alias', 'constructor')).code).toBe(0)
  expect((await pick('--model', 'constructor/orbit')).code).toBe(0)
})

for (const cmd of ['adopt', 'add', 'remove']) {
  test(`${cmd} recovers on either side of the config write`, async () => {
    const { sb, file, folder, account } = machine()
    const record = join(sb.home, 'accounts.json')
    const add = ['add', 'codex', '--id', 'blue', '--home', '~/blue']
    folder('blue')
    if (cmd !== 'adopt') expect((await account(...(cmd === 'add' ? ['adopt'] : add))).code).toBe(0)
    const args = cmd === 'add' ? add : cmd === 'remove' ? ['remove', 'blue'] : ['adopt']
    const contents = (path: string) => (existsSync(path) ? readFileSync(path, 'utf8') : undefined)
    const original = contents(file)
    const bindings = contents(record)
    // Block one durable write by occupying its temporary path in the CLI process.
    const path = sb.env.PATH
    const bin = folder('wrapper')
    for (const target of [file, record]) {
      writeFileSync(join(bin, 'bun'), `#!/bin/sh\n/bin/mkdir "${target}.$$.tmp"\nexec "${process.execPath}" "$@"\n`, {
        mode: 0o700
      })
      sb.env.PATH = bin + ':' + path
      expect((await account(...args)).code).not.toBe(0)
      expect(contents(record)).toBe(bindings)
      if (target === file) expect(contents(file)).toBe(original)
    }
    sb.env.PATH = path
    expect(contents(file)).not.toBe(original)
    const listed = await account('list')
    expect(listed.code).toBe(0)
    expect(listed.stdout.includes('blue\t')).toBe(cmd === 'add')
    const restored = JSON.parse(readFileSync(record, 'utf8'))
    expect(restored.codex2.home).toBe('~/.codex-2')
    if (cmd !== 'adopt') expect(!!restored.blue.retired).toBe(cmd === 'remove')
  })
}

for (const [what, bad] of [
  ['syntax', 'agent = "hidden'],
  ['agent', 'agent = "hidden"'],
  ['type', 'agent = "agy"\nreserve = "hidden"'],
  ['unknown field', 'agent = "agy"\nextra = "hidden"'],
  ['token', 'agent = "claude"\ntoken = "hidden-key"'],
  ['mixed case token', 'agent = "claude"\ntoken = "K_hidden123"'],
  ['leading underscore token', 'agent = "claude"\ntoken = "_VAR"'],
  ['leading digit token', 'agent = "claude"\ntoken = "1VAR"'],
  ['invalid ID', 'agent = "agy"\n[accounts.Bad]\nagent = "agy"'],
  ['alias used twice', 'agent = "agy"\nalias = "dup"\n[accounts.red]\nagent = "meta"\nalias = "dup"'],
  ['built-in alias collision', 'agent = "agy"\nalias = "codex2"'],
  ['other agent ID', 'agent = "agy"\n[accounts.meta]\nagent = "agy"'],
  ['two IDs on one folder', 'agent = "codex"\nhome = "~/blue"\n[accounts.red]\nagent = "codex"\nhome = "~/same"'],
  ['duplicate variable', 'agent = "claude"\ntoken = "VAR"\n[accounts.red]\nagent = "claude"\ntoken = "VAR"'],
  ['outside', 'agent = "codex"\nhome = "/tmp"'],
  ['link', 'agent = "codex"\nhome = "~/out"'],
  ['worker', 'agent = "codex"\nhome = "~/.claude-main-fanout"'],
  ['missing', 'agent = "codex"\nhome = "~/hidden"'],
  ['regular file', 'agent = "codex"\nhome = "~/catalog.csv"']
]) {
  test(`refuses ${what} without quoting the value`, async () => {
    const { sb, folder, configure, pick } = machine()
    symlinkSync(folder('blue'), join(sb.home, 'same'))
    symlinkSync('/tmp', join(sb.home, 'out'))
    folder('.claude-main-fanout')
    configure(config + '[accounts.blue]\n' + bad)
    const r = await pick()
    expect(r.code).not.toBe(0)
    expect(r.stderr).toMatch(/config\.toml:\d+:/)
    expect(r.stderr).not.toContain('hidden')
    expect(sb.ledger()).toHaveLength(0)
  })
}

for (const field of ['home', 'agent', 'token']) {
  test(`cannot rebind ${field}`, async () => {
    const { folder, configure, account } = machine()
    folder('blue')
    folder('other')
    const original = config + login.replace('codex', 'claude') + 'token = "FIRST"\n'
    configure(original)
    expect((await account('list')).code).toBe(0)
    configure(config)
    expect((await account('list')).stdout).toBe('')
    configure(
      original.replace(
        ...((field === 'agent'
          ? ['claude', 'meta']
          : field === 'home'
            ? ['~/blue', '~/other']
            : ['FIRST', 'SECOND']) as [string, string])
      )
    )
    expect((await account('list')).stderr).toContain(field)
    configure(original)
    expect((await account('list')).stdout).toContain('blue\tclaude')
  })
}

for (const bad of ['missing', 'broken']) {
  test(`a ${bad} config with a record stops routing and probes, history stays readable`, async () => {
    const { sb, file, folder, configure, account, job } = machine()
    configure(config + '[accounts.agy]\nagent = "agy"\n')
    expect((await account('list')).code).toBe(0)
    if (bad === 'missing') unlinkSync(file)
    else configure('version = "hidden"\n')
    const log = join(sb.home, 'lazy')
    sb.env.FANOUT_NO_LAZY = '0'
    sb.env.FANOUT_LAZY_LOG = log
    for (const args of [
      ['pick', ...job],
      ['run', ...job],
      ['doctor'],
      ['usage'],
      ['upkeep', '--only', 'discover'],
      ['__probe-models']
    ]) {
      const r = await sb.fanout(args)
      expect(r.code).not.toBe(0)
      expect(r.stderr).toContain('config.toml')
    }
    expect(await sb.fanout(['hook', 'stop'])).toEqual({ code: 0, stdout: '', stderr: '' })
    sb.env.CLAUDE_CONFIG_DIR = sb.home
    writeFileSync(join(folder('projects/demo'), 'sample.jsonl'), '{"type":"user"}\n')
    for (const args of [['status', '--brief'], ['report'], ['incident', 'list'], ['insights']]) {
      const r = await sb.fanout(args)
      expect(r.code, r.stderr).toBe(0)
      expect(r.stderr.match(/config\.toml/g)).toHaveLength(1)
      expect(r.stderr).not.toContain('hidden')
    }
    for (const name of ['self-check', '--version']) expect((await sb.fanout([name])).code).toBe(0)
    expect(existsSync(log)).toBe(false)
  }, 15000)
}

for (const [agent, model] of [
  ['meta', 'flare'],
  ['river', 'flow'],
  ['modelscope', 'glow'],
  ['openrouter-fanout', 'halo'],
  ['omp', 'gpt-x'],
  ['opencode', 'vendor/paid'],
  ['codex', 'orbit']
]) {
  test(`a free catalog line cannot grant ${agent} spending`, async () => {
    const { sb, folder, configure, run, pick, account } = machine()
    writeFileSync(join(folder('blue'), 'auth.json'), JSON.stringify({ auth_mode: 'apikey' }))
    configure(config + `[accounts.blue]\nagent = "${agent}"\nhome = "~/blue"\n`)
    sb.catalog(header + `blue,${model},1,free,trial,high,any,0,1,2\n`)
    for (const bin of ['claude', 'codex', 'opencode', 'omp']) sb.bin(bin, '#!/bin/sh\necho started > "$HOME/called"\n')
    const key = 'blue/' + model
    const denied = await run(key)
    expect(denied.code).not.toBe(0)
    expect(denied.stdout).toContain(`agent-ops account add ${agent} --id blue --paid`)
    expect(existsSync(join(sb.home, 'called'))).toBe(false)
    expect(sb.ledger()).toHaveLength(0)
    expect((await account('add', agent, '--id', 'blue', '--paid')).code).toBe(0)
    expect((await pick('--model', key)).stdout).toContain(`PAID ${key} ESTIMATE`)
    expect((await pick('--model', key, '--no-paid')).code).not.toBe(0)
  })
}

for (const id of ['blue', 'meta']) {
  test(`old job and lease without agent finish for removed ${id} with missing config`, async () => {
    const { sb, account, file, folder, configure } = machine()
    sb.catalog(header + 'meta,flare,1,paid,active,high,any,0,1,2\n')
    configure(config + `[accounts.${id}]\nagent = "meta"\npaid = true\n`)
    expect((await account('remove', id)).code).toBe(0)
    unlinkSync(file)
    const job = '01J00000000000000000000000'
    const ts = new Date(Date.now() - 10000).toISOString()
    const start = {
      ts,
      job,
      root: job,
      harness: id,
      model: 'flare',
      billing: 'paid',
      kind: 'inventory',
      tier: 1,
      attempt: 1,
      caller: 'test'
    }
    sb.seed([{ ...start, event: 'job_start' }])
    writeFileSync(join(folder('run'), job + '.lease'), JSON.stringify({ ...start, started: ts, pid: 0, pgid: 0 }))
    writeFileSync(join(folder('logs'), job + '.log'), readFileSync(join(import.meta.dir, 'fixtures/meta/ok.txt')))
    const result = await sb.fanout(['wait', job, '--max', '1'])
    expect(result.stdout).toContain(`harness=${id} model=flare outcome=worker_error`)
    expect(result.stdout).toContain('actual $1.20')
    expect(sb.ledger().find((e) => e.event === 'job_end')).toMatchObject({
      v: 1,
      harness: id,
      agent: 'meta',
      cost_usd: 1.2
    })
    expect(result.stderr.match(/config\.toml/g)).toHaveLength(1)
    for (const args of [
      ['ack', job],
      ['verdict', job, 'rejected']
    ]) {
      const r = await sb.fanout(args)
      expect(r.code).toBe(0)
      expect(r.stderr.match(/config\.toml/g)).toHaveLength(1)
    }
    expect((await sb.fanout(['report'])).stdout).toContain(id + '\tflare')
    expect((await sb.fanout(['run'])).stderr).toContain('config.toml')
  }, 10000)
}

test('a fresh empty record never enables defaults and the first add selects just one', async () => {
  const { sb, account, pick } = machine()
  writeFileSync(join(sb.home, 'accounts.json'), '{}')
  expect((await pick()).stderr).toContain('config.toml')
  expect((await account('add', 'agy')).code).toBe(0)
  expect((await account('list')).stdout.trim().split('\n')).toHaveLength(1)
  expect((await account('list')).stdout).not.toContain('meta')
})

test('disabled model tests and denied probes start no CLI', async () => {
  const { sb, configure } = machine()
  configure(config + 'model_tests = false\n[accounts.ink]\nagent = "omp"\n')
  sb.catalog(header + 'ink,claude-haiku-5-5,1,free,trial,high,any\n')
  sb.env.OPENAI_API_KEY = 'dummy'
  sb.bin('omp', '#!/bin/sh\necho started > "$HOME/called"\n')
  for (const step of ['smoke', 'discover']) expect((await sb.fanout(['upkeep', '--only', step])).code).toBe(0)
  expect(sb.ledger().find((e) => e.step === 'smoke')?.status).toBe('skipped')
  expect((await sb.fanout(['doctor'])).stdout).toContain('agent-ops account add omp --id ink --paid')
  expect(existsSync(join(sb.home, 'called'))).toBe(false)
})

test('Claude copies the template and reads only its own variable in precedence order', async () => {
  const { sb, configure, run, pick } = machine()
  configure(config + 'secrets = "~/vars"\n[accounts.blue]\nagent = "claude"\ntoken = "BLUE_VAR"\nalias = "sky"\n')
  sb.catalog(header + 'claude,arc,3,subscription,active,high,any\n')
  sb.catalogPrivate('harness,model,tier,efforts\nclaude,*,2,low\nblue,arc,1,\n')
  expect((await pick()).stdout).toContain('blue/arc tier=1 effort=low')
  const standard = join(sb.home, 'vars')
  const custom = join(sb.home, 'custom')
  writeFileSync(standard, 'BLUE_VAR=from-file\n')
  writeFileSync(custom, 'export BLUE_VAR="from-override"\n')
  for (const source of ['from-file', 'from-override', 'from-env']) {
    if (source === 'from-override') sb.env.FANOUT_SECRETS = custom
    if (source === 'from-env') sb.env.BLUE_VAR = source
    sb.bin(
      'claude',
      `#!/bin/sh
[ "$CLAUDE_CODE_OAUTH_TOKEN" = "${source}" ] || exit 9
echo '{"type":"result","subtype":"success","is_error":false}'`
    )
    expect((await run('sky/arc')).code).toBe(0)
  }
})

test('file order breaks ties among regular accounts and reserves regardless of ID', async () => {
  const { sb, configure, pick } = machine()
  const ids = ['yellow', 'violet', 'green', 'blue']
  configure(
    config + ids.map((id, i) => `[accounts.${id}]\nagent="claude"\ntoken="VAR_${i}"\nreserve=${i % 2 === 0}\n`).join('')
  )
  sb.catalog(header + 'claude,arc,3,subscription,active,high,any\n')
  expect(candidates((await pick()).stdout)).toEqual(['violet/arc', 'blue/arc', 'yellow/arc', 'green/arc'])
  expect((await pick('--model', 'arc')).stdout).toStartWith('PICK harness=violet ')
})

test('a deleted config after a free job cannot bring back the defaults', async () => {
  const { sb, file, configure, run, pick } = machine()
  configure(config + '[accounts.agy]\nagent="agy"\n')
  sb.catalog(header + 'agy,arc,1,subscription,active,low,any\n')
  sb.bin('agy', '#!/bin/sh\necho done\n')
  expect((await run('agy/arc')).code).toBe(0)
  unlinkSync(file)
  expect((await pick()).stderr).toContain('config.toml')
  expect((await run('agy/arc')).stderr).toContain('config.toml')
  expect(sb.ledger().filter((e) => e.event === 'job_start')).toHaveLength(1)
})

test('legacy spelling is literal in paths and account names', async () => {
  const { sb, account, configure } = machine()
  configure(config)
  expect((await account('add', 'agy', '--id', 'other', '--name', 'claude-fanout')).code).toBe(0)
  expect((await account('list')).stdout).toContain('other\tagy\tclaude-fanout')
  writeFileSync(join(sb.repo, 'claude-fanout'), 'inspect this folder')
  sb.catalog(header + 'other,arc,1,subscription,active,low,any\n')
  expect((await sb.fanout(['pick', '--kind', 'inventory', '--brief', 'claude-fanout', '--public'])).code).toBe(0)
})

test('a lock of a killed command is taken over, a live one is not', async () => {
  const { sb, folder, account } = machine()
  folder('blue')
  const lock = join(sb.home, 'run', 'accounts.lock')
  mkdirSync(join(sb.home, 'run'), { recursive: true })
  const dead = Bun.spawnSync(['true']).pid
  writeFileSync(lock, String(process.pid))
  expect((await account('add', 'codex', '--id', 'blue', '--home', '~/blue')).code).not.toBe(0)
  writeFileSync(lock, String(dead))
  expect((await account('add', 'codex', '--id', 'blue', '--home', '~/blue')).code).toBe(0)
  expect(existsSync(lock)).toBe(false)
  writeFileSync(lock, JSON.stringify({ pid: process.pid, startTicks: 1 }))
  writeFileSync(join(sb.home, 'run/stale.lease'), JSON.stringify({ pid: dead }))
  expect((await account('remove', 'blue')).code).toBe(0)
  expect(existsSync(join(sb.home, 'run/stale.lease'))).toBe(false)
})

test('a login folder that is gone switches off only its own account', async () => {
  const { sb, folder, configure, pick } = machine()
  const blue = folder('parent')
  folder('parent/blue')
  folder('green')
  sb.catalog(header + template)
  sb.seedLearned('catalog.auto.json', [
    {
      rows: ['blue', 'green'].map((harness) => ({
        harness,
        model: 'orbit',
        tier: 1,
        billing: 'subscription',
        status: 'active'
      }))
    }
  ])
  configure(config + login.replace('~/blue', '~/parent/blue') + '[accounts.green]\nagent = "codex"\nhome = "~/green"\n')
  expect(candidates((await pick()).stdout)).toEqual(['blue/orbit', 'green/orbit'])
  renameSync(blue, blue + '-away')
  const r = await pick()
  expect(r.code).toBe(0)
  expect(candidates(r.stdout)).toEqual(['green/orbit'])
})

test('legacy OMP uses the saved OpenAI key, then only the environment, before and after adoption', async () => {
  const { sb, folder, account, run } = machine()
  const dir = folder('.config/tolong')
  const key = join(dir, 'omp-openai.key')
  writeFileSync(join(dir, 'secrets.env'), 'OPENAI_API_KEY=unused\n')
  sb.catalog(header + 'omp,gpt-test,1,paid,active,high,any,0,1,2\n')
  sb.bin(
    'omp',
    `#!/bin/sh
echo "$OPENAI_API_KEY" >> "$HOME/called"
echo '{"type":"message_end","message":{"role":"assistant","usage":{"input":1,"output":2,"cost":{"total":0.02}}}}'`
  )
  for (const adopt of [false, true]) {
    if (adopt) expect((await account('adopt')).code).toBe(0)
    if (adopt) sb.env.FANOUT_SECRETS = join(dir, 'secrets.env')
    sb.env.OPENAI_API_KEY = 'environment'
    for (const value of ['saved\n', '']) {
      writeFileSync(key, value)
      const result = await run('omp/gpt-test')
      expect(result.stdout).toContain('actual $0.02')
    }
  }
  delete sb.env.OPENAI_API_KEY
  expect((await run('omp/gpt-test')).code).not.toBe(0)
  expect(readFileSync(join(sb.home, 'called'), 'utf8')).toBe('saved\nenvironment\nsaved\nenvironment\n')
})

test('extra logins need a distinct credential the adapter uses and AGY has only one login', async () => {
  const { sb, account, folder, run } = machine()
  folder('blue')
  for (const agent of ['opencode', 'river', 'openrouter-fanout', 'modelscope', 'omp']) {
    expect((await account('add', agent, '--id', 'other')).stderr).toContain('home')
    if (agent !== 'omp')
      expect((await account('add', agent, '--id', 'other', '--token', 'SECOND')).stderr).toContain('home')
  }
  expect((await account('add', 'agy', '--id', 'other', '--home', '~/blue')).stderr).toContain('keyring')
  expect((await account('add', 'omp', '--id', 'blue', '--home', '~/blue', '--paid')).code).toBe(0)
  sb.env.OPENAI_API_KEY = 'environment'
  sb.catalog(header + 'blue,gpt-test,1,paid,active,high,any,0,1,2\n')
  sb.bin('omp', '#!/bin/sh\necho started > "$HOME/called"\n')
  expect((await run('blue/gpt-test')).stdout).toContain('no Anthropic or OpenAI API key')
  expect(existsSync(join(sb.home, 'called'))).toBe(false)
})

test('different proxy folders need different ports, also after a proxy config edit', async () => {
  const { folder, account, pick } = machine()
  writeFileSync(join(folder('.cli-proxy-api'), 'config.yaml'), 'port: 8317\n')
  const other = join(folder('blue'), 'config.yaml')
  writeFileSync(other, 'port: 8317\n')
  expect((await account('adopt')).code).toBe(0)
  expect((await account('add', 'river', '--id', 'blue', '--home', '~/.cli-proxy-api')).stderr).toContain(
    'separate proxy folder'
  )
  for (const agent of ['river', 'openrouter-fanout', 'modelscope']) {
    const r = await account('add', agent, '--id', 'blue', '--home', '~/blue')
    expect(r.stderr).toContain('proxy port 8317')
  }
  writeFileSync(other, 'port: 8318\n')
  expect((await account('add', 'river', '--id', 'blue', '--home', '~/blue')).code).toBe(0)
  writeFileSync(other, 'port: 8317\n')
  expect((await pick()).stderr).toContain('proxy port 8317')
})

test('a broken config on retry saves the failed block, costs and notification', async () => {
  const { sb, configure, job } = machine()
  configure(config + '[accounts.omp]\nagent="omp"\npaid=true\n')
  sb.catalog(header + 'omp,gpt-test,1,paid,active,high,any,0,1,2\n')
  sb.env.OPENAI_API_KEY = 'fixture'
  sb.env.FANOUT_NOTIFY_CMD = sb.bin('notify', '#!/bin/sh\necho "$@" >> "$HOME/notice"\n')
  sb.bin(
    'omp',
    `#!/bin/sh
echo 'version = "hidden"' > "$HOME/.config/agent-ops/config.toml"
echo '{"type":"message_end","message":{"role":"assistant","usage":{"input":1,"output":2,"cost":{"total":0.02}}}}'
exit 1`
  )
  const r = await sb.fanout(['run', ...job, '--in-place', '--max-attempts', '2'])
  expect(r.code).toBe(1)
  expect(r.stdout).toMatch(/FAILED .*config\.toml/)
  expect(r.stdout).toContain('COST paid API (omp/gpt-test)')
  expect(r.stdout).toContain('actual $0.02')
  expect(r.stdout + r.stderr).not.toContain('hidden')
  const starts = sb.ledger().filter((e) => e.event === 'job_start')
  expect(starts).toHaveLength(1)
  expect((await sb.fanout(['wait', String(starts[0].job)])).stdout).toBe(r.stdout)
  expect(readFileSync(join(sb.home, 'notice'), 'utf8')).toContain('paid job')
})

test('breaking config while waiting for the first trial leaves a result and frees the slot', async () => {
  const { sb, folder, configure, job } = machine()
  configure(config + '[accounts.agy]\nagent="agy"\n')
  sb.catalog(header + 'agy,arc,1,subscription,trial,low,any\n')
  sb.bin('agy', '#!/bin/sh\necho started > "$HOME/called"\n')
  const lock = join(folder('run'), 'trial-agy%2Farc.lock')
  writeFileSync(lock, JSON.stringify({ pid: process.pid, startTicks: readStartTicks(process.pid) }))
  const child = sb.start(['run', ...job, '--in-place', '--pin', '--model', 'agy/arc', '--timeout', '4'])
  await waitFor(() => child.stderrSoFar().includes('waiting for trial slot'), 3000)
  configure('version = 2\n')
  unlinkSync(lock)
  const r = await child.done()
  expect(r.code).toBe(1)
  expect(r.stdout).toMatch(/FAILED .*config\.toml/)
  expect(existsSync(lock)).toBe(false)
  expect(existsSync(join(sb.home, 'called'))).toBe(false)
  const end = sb.ledger().find((e) => e.event === 'chain_end')
  expect(end?.outcome).toBe('no_attempt')
  expect((await sb.fanout(['wait', String(end?.job)])).stdout).toBe(r.stdout)
})

test('revoking spending before a retry restores the turn limit for the fallback', async () => {
  const { sb, configure, job } = machine()
  configure(config + '[accounts.meta]\nagent="meta"\npaid=true\n[accounts.agy]\nagent="agy"\n')
  sb.catalog(header + 'meta,flare,1,paid,active,high,any,0,1,2\nagy,arc,2,subscription,active,low,any\n')
  sb.env.META_MODEL_API_KEY = 'fixture'
  sb.bin(
    'claude',
    `#!/bin/sh
/bin/sed -i 's/paid=true/paid=false/' "$HOME/.config/agent-ops/config.toml"
/bin/cat "${join(import.meta.dir, 'fixtures/meta/max-turns.txt')}"
exit 1`
  )
  sb.bin('agy', '#!/bin/sh\necho done\n')
  const r = await sb.fanout(['run', ...job, '--in-place', '--model', 'meta/flare'])
  expect(r.code).toBe(0)
  const starts = sb.ledger().filter((e) => e.event === 'job_start')
  expect(starts).toHaveLength(2)
  expect(starts[1]).toMatchObject({ harness: 'agy', reason: 'fallback', max_turns: starts[0].max_turns })
  expect(r.stdout).toContain('needs paid = true')
})

test('invalid token names never reach the config, record or output', async () => {
  const { sb, account, file } = machine()
  const value = 'Example_key123'
  const r = await account('add', 'meta', '--id', 'other', '--token', value)
  expect(r.code).not.toBe(0)
  expect(r.stdout + r.stderr).not.toContain(value)
  expect(existsSync(file)).toBe(false)
  expect(existsSync(join(sb.home, 'accounts.json'))).toBe(false)
})

test('configured API Codex needs prices, ranks as paid and reports cost', async () => {
  const { sb, folder, account, pick, run } = machine()
  writeFileSync(join(folder('.codex'), 'auth.json'), '{"auth_mode":"apikey"}')
  sb.catalog(header + template)
  expect((await pick()).stdout).toContain('billing=subscription')
  expect((await account('adopt')).code).toBe(0)
  const unpriced = await pick()
  expect(unpriced.code).not.toBe(0)
  expect(unpriced.stderr).toContain('paid row needs price_in and price_out')
  sb.catalog(header + template.trim() + ',0,1,2\nagy,arc,1,subscription,active,low,any\n')
  const priced = await pick()
  expect(candidates(priced.stdout)).toEqual(['agy/arc', 'codex/orbit'])
  expect(priced.stdout).toContain('PAID codex/orbit ESTIMATE')
  sb.bin('codex', `#!/bin/sh\n/bin/cat "${join(import.meta.dir, 'fixtures/codex/ok.txt')}"\n`)
  const result = await run('codex/orbit')
  expect(result.stdout).toContain('COST paid API (codex/orbit)')
  expect(sb.ledger().find((e) => e.event === 'job_start')).toMatchObject({ billing: 'paid' })
})

test('adoption grants no spending on damaged or keyring credentials', async () => {
  const { sb, folder, file, account, pick } = machine()
  writeFileSync(join(folder('.codex'), 'auth.json'), '{"hidden":')
  writeFileSync(join(folder('.codex-2'), 'config.toml'), 'cli_auth_credentials_store = "keyring"\n')
  sb.catalog(
    header + 'codex,orbit,1,subscription,active,high,any,0,1,2\ncodex2,orbit,1,subscription,active,high,any,0,1,2\n'
  )
  expect((await account('adopt')).code).toBe(0)
  const doc = Bun.TOML.parse(readFileSync(file, 'utf8')) as any
  for (const id of ['codex', 'codex2']) expect(doc.accounts[id].paid).toBeUndefined()
  expect((await account('list')).stdout).toContain('damaged auth.json')
  expect((await pick('--model', 'codex/orbit')).stdout).toContain('damaged auth.json')
  expect((await sb.fanout(['doctor'])).stdout).toContain('codex login')
  expect((await pick('--model', 'codex2/orbit')).stdout).toContain('needs paid = true')
  expect((await account('add', 'codex', '--id', 'codex2', '--paid')).code).toBe(0)
  expect((await pick()).stdout).toContain('PAID codex2/orbit ESTIMATE')
})

test('broken record leaves status empty and daily updates active without starting upkeep', async () => {
  const { sb, folder } = machine()
  sb.catalog(header + template)
  writeFileSync(join(sb.home, 'accounts.json'), '{')
  sb.env.FANOUT_NO_LAZY = '0'
  sb.env.FANOUT_LAZY_LOG = join(sb.home, 'lazy')
  symlinkSync('/bin/sh', join(sb.home, 'bin/sh'))
  const app = folder('.local/lib/agent-ops/app')
  writeFileSync(join(app, 'update.sh'), 'echo "$1" > "$HOME/updated"\n')
  const result = await sb.fanout(['status'])
  expect(result.code).toBe(0)
  expect(result.stderr.match(/accounts\.json/g)).toHaveLength(1)
  expect(result.stdout).not.toContain('codex/orbit')
  const log = join(sb.home, 'updated')
  await waitFor(() => existsSync(log))
  expect(readFileSync(log, 'utf8')).toBe('daily\n')
  expect(existsSync(sb.env.FANOUT_LAZY_LOG)).toBe(false)
})

test('usage display and credit IDs cannot be account IDs', async () => {
  const { account, configure } = machine()
  configure(config + '[accounts.blue]\nagent="omp"\n')
  for (const id of ['openrouter', 'agentrun', 'openai-api', 'anthropic-api', 'blue-openai-api', 'blue-anthropic-api'])
    expect((await account('add', 'agy', '--id', id)).stderr).toContain('id:')
})

test('usage probes the default Claude login without an override and the second through its own folder', async () => {
  const { sb, folder, account } = machine()
  folder('.claude-2')
  sb.env.CLAUDE_CONFIG_DIR = 'unrelated'
  sb.bin(
    'claude',
    `#!/bin/sh
case "$CLAUDE_CONFIG_DIR" in
  "") echo "Current session: 10% used" ;;
  "$HOME/.claude-2") echo "Current session: 30% used" ;;
esac`
  )
  for (const adopt of [false, true]) {
    if (adopt) expect((await account('adopt')).code).toBe(0)
    const usage = await sb.fanout(['usage', '--json'])
    expect(JSON.parse(usage.stdout).slice(0, 2)).toMatchObject([
      { id: 'claude', meters: [{ leftPct: 90 }] },
      { id: 'claude2', meters: [{ leftPct: 70 }] }
    ])
  }
})

test('the Codex sign-in mode decides what costs money, not a leftover key', async () => {
  const { sb, folder, file, account, pick } = machine()
  const auth = join(folder('.codex'), 'auth.json')
  sb.catalog(header + template)
  const modes: [object, boolean][] = [
    [{ auth_mode: 'chatgpt', OPENAI_API_KEY: 'left-over' }, true],
    [{ auth_mode: 'chatgptAuthTokens' }, true],
    [{ OPENAI_API_KEY: null }, true],
    [{ OPENAI_API_KEY: 'only' }, false],
    [{ auth_mode: 'apikey' }, false],
    [{ auth_mode: 'something-new' }, false]
  ]
  for (const [doc, free] of modes) {
    writeFileSync(auth, JSON.stringify(doc))
    expect(candidates((await pick('--no-paid')).stdout), JSON.stringify(doc)).toEqual(free ? ['codex/orbit'] : [])
  }
  writeFileSync(auth, JSON.stringify(modes[0][0]))
  expect((await account('adopt')).code).toBe(0)
  expect((Bun.TOML.parse(readFileSync(file, 'utf8')) as any).accounts.codex.paid).toBeUndefined()
  expect((await pick()).stdout).toContain('billing=subscription')
  writeFileSync(auth, JSON.stringify(modes[5][0]))
  sb.catalog(header + template.trim() + ',0,1,2\n')
  expect((await pick('--model', 'codex/orbit')).stdout).toContain('needs paid = true')
})

test('a lock emptied by a power cut is taken over, a fresh one is not', async () => {
  const { folder, account } = machine()
  folder('blue')
  const lock = join(folder('run'), 'accounts.lock')
  const add = () => account('add', 'codex', '--id', 'blue', '--home', '~/blue')
  for (const text of ['', '\0\0\0\0']) {
    writeFileSync(lock, text)
    expect((await add()).stderr).toContain('locked')
  }
  const old = Date.now() / 1000 - 60
  utimesSync(lock, old, old)
  expect((await add()).code).toBe(0)
  expect(existsSync(lock)).toBe(false)
})

for (const [how, path] of [
  ['through a dangling link', '~/blue'],
  ['under a linked parent', '~/link/blue'],
  ['with a trailing slash', '~/blue/']
]) {
  test(`a login folder that goes away ${how} switches off only its own account`, async () => {
    const { sb, folder, configure, pick } = machine()
    folder('green')
    const real = folder('store/blue')
    if (path === '~/link/blue') symlinkSync(join(sb.home, 'store'), join(sb.home, 'link'))
    else if (path === '~/blue') symlinkSync(real, join(sb.home, 'blue'))
    else folder('blue')
    sb.catalog(
      header + template + 'blue,orbit,1,subscription,active,high,any\ngreen,orbit,1,subscription,active,high,any\n'
    )
    configure(config + login.replace('~/blue', path) + '[accounts.green]\nagent = "codex"\nhome = "~/green"\n')
    expect(candidates((await pick()).stdout)).toEqual(['blue/orbit', 'green/orbit'])
    const gone = path === '~/blue/' ? join(sb.home, 'blue') : real
    renameSync(gone, gone + '-away')
    const r = await pick()
    expect(r.stderr).not.toContain('config.toml')
    expect(candidates(r.stdout)).toEqual(['green/orbit'])
  })
}

test('runs that start together after a hand edit all read the new config', async () => {
  const { sb, folder, configure, pick } = machine()
  folder('blue')
  sb.catalog(header + template + 'blue,orbit,1,subscription,active,high,any\n')
  configure(config + login)
  const all = await Promise.all(Array.from({ length: 6 }, () => pick()))
  for (const r of all) expect(candidates(r.stdout), r.stderr).toEqual(['blue/orbit'])
})

test('an interrupted API-key job keeps its cost after its account is gone', async () => {
  const { sb, folder, configure } = machine()
  sb.catalog(header + 'codex,orbit,1,subscription,active,high,any,0,1,2\n')
  configure('version = 1\nbroken')
  const job = '01J00000000000000000000001'
  const ts = new Date(Date.now() - 10000).toISOString()
  const start = { ts, job, root: job, harness: 'codex', agent: 'codex', model: 'orbit', billing: 'paid' }
  sb.seed([{ ...start, kind: 'inventory', tier: 1, attempt: 1, caller: 'test', event: 'job_start' }])
  writeFileSync(join(folder('run'), job + '.lease'), JSON.stringify({ ...start, started: ts, pid: 0, pgid: 0 }))
  writeFileSync(join(folder('logs'), job + '.log'), readFileSync(join(import.meta.dir, 'fixtures/codex/ok.txt')))
  await sb.fanout(['wait', job, '--max', '1'])
  expect(sb.ledger().find((e) => e.event === 'job_end')?.cost_usd).toBeGreaterThan(0)
})
