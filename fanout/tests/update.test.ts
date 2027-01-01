import { afterAll, beforeAll, beforeEach, expect, test } from 'bun:test'
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { sandbox, waitFor } from './helpers/sandbox'

const dir = mkdtempSync(join(tmpdir(), 'fanout-releases-'))
const build = dir + '/build'
const platform = 'linux-' + process.arch
const latest = '/latest/download/release.json'
const key = dir + '/key'
const read = (file: string) => readFileSync(file, 'utf8')
const hash = (data: Buffer) => new Bun.CryptoHasher('sha256').update(data).digest('hex')
let home: string, app: string, bin: string, script: string, env: Record<string, string>
let server: ReturnType<typeof Bun.serve>
let files: Record<string, Buffer>, requests: string[], redirect: string, hold: Promise<void> | undefined
function tool(args: string[], input?: Buffer) {
  const p = Bun.spawnSync(args, { cwd: dir, stdin: input })
  expect(p.exitCode, p.stderr.toString()).toBe(0)
  return p.stdout
}
async function run(...args: string[]) {
  const p = Bun.spawn(args, { cwd: home, env, stderr: 'pipe', stdout: 'pipe' })
  const [code, stdout, stderr] = await Promise.all([
    p.exited,
    new Response(p.stdout).text(),
    new Response(p.stderr).text()
  ])
  return { code, out: stdout + stderr }
}
async function ok(...args: string[]) {
  const { code, out } = await run(...args)
  expect(code, out).toBe(0)
  return out
}
const update = (...args: string[]) => ok(bin, 'update', ...args)
const active = () =>
  readlinkSync(app + '/active')
    .split('/')
    .pop()
const state = () => JSON.parse(read(app + '/state.json'))
function executable(path: string, body: string) {
  writeFileSync(path, '#!/bin/sh\n' + body + '\n')
  chmodSync(path, 0o755)
}
beforeAll(() => {
  for (const file of [key, key + '2']) tool(['ssh-keygen', '-q', '-t', 'ed25519', '-N', '', '-f', file])
  tool([
    'openssl',
    'req',
    '-x509',
    '-newkey',
    'rsa:2048',
    '-nodes',
    '-subj',
    '/CN=127.0.0.1',
    '-addext',
    'subjectAltName=IP:127.0.0.1',
    '-keyout',
    'tls',
    '-out',
    'cert'
  ])
  server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    tls: { key: read(dir + '/tls'), cert: read(dir + '/cert') },
    async fetch(req) {
      const path = new URL(req.url).pathname
      requests.push(path)
      await hold
      if (redirect && path === latest) return Response.redirect(redirect)
      return files[path] ? new Response(new Uint8Array(files[path])) : new Response(null, { status: 404 })
    }
  })
  tool([
    process.execPath,
    join(import.meta.dir, '../install/compile.ts'),
    '--out',
    build,
    '--version',
    '0.2.1',
    '--pack',
    dir + '/real.tar.gz',
    '--test-key',
    read(key + '.pub').trim(),
    '--test-base',
    server.url.origin
  ])
}, 40000)
afterAll(async () => {
  await server?.stop(true)
  rmSync(dir, { recursive: true, force: true })
})
beforeEach(() => {
  home = mkdtempSync(dir + '/home-')
  app = home + '/.local/lib/agent-ops/app'
  script = app + '/update.sh'
  bin = app + '/active/fanout'
  env = {
    HOME: home,
    PATH: home + ':' + process.env.PATH,
    NODE_EXTRA_CA_CERTS: dir + '/cert',
    FANOUT_NO_LAZY: '1',
    RELEASE_KEY: 'bad',
    RELEASE_BASE: 'https://127.0.0.1:1'
  }
  install()
  files = {}
  requests = []
  redirect = ''
})
function install() {
  mkdirSync(app + '/versions', { recursive: true })
  tool(['cp', '-al', build, app + '/versions/0.2.0'])
  rmSync(app + '/versions/0.2.0/BUILD')
  writeFileSync(app + '/versions/0.2.0/BUILD', 'version=0.2.0\n')
  symlinkSync('versions/0.2.0', app + '/active')
  copyFileSync(build + '/update.sh', script)
}

function sign(data: Buffer, file = key, namespace = 'agent-ops-app') {
  files[latest] = data
  files[latest + '.sig'] = tool(['ssh-keygen', '-Y', 'sign', '-f', file, '-n', namespace], data)
}
function publish(data: Buffer, version = '0.2.1') {
  const name = 'agent-ops-' + version + '-' + platform + '.tar.gz'
  const path = '/download/v' + version + '/' + name
  files[path] = data
  const item = { name, size: data.length, sha256: hash(data) }
  const manifest = { product: 'agent-ops', schema: 1, version, commit: 'a'.repeat(40), platforms: { [platform]: item } }
  sign(Buffer.from(JSON.stringify(manifest)))
  return { manifest, path, item }
}
function release(version = '0.2.1', body = '', extra: string[] = []) {
  const root = 'agent-ops-' + version + '-' + platform
  const folder = mkdtempSync(dir + '/archive-')
  const dest = folder + '/' + root
  mkdirSync(dest + '/skill', { recursive: true })
  writeFileSync(dest + '/skill/SKILL.md', version)
  writeFileSync(dest + '/BUILD', 'version=' + version + '\narch=' + process.arch + '\n')
  writeFileSync(dest + '/update.sh', read(build + '/update.sh') + '\n# ' + version + '\n', { mode: 0o755 })
  executable(
    dest + '/fanout',
    `${body}
here=$(dirname "$(readlink -f "$0")")
ln -f "${build}/fanout" "$here/real" 2>/dev/null || :
[ -d "$here/lib" ] || cp -al "${build}/lib" "$here/lib"
exec "$here/real" "$@"`
  )
  writeFileSync(folder + '/file', 'unexpected')
  if (extra.includes('large')) tool(['truncate', '-s', '600000001', folder + '/large'])
  symlinkSync('/tmp', folder + '/link')
  tool(['mkfifo', folder + '/pipe'])
  const data = tool(['tar', '-czf', '-', '-C', folder, ...extra, root])
  return publish(data, version)
}

test('the packed download upgrades a fanout-only install and rolls back offline', async () => {
  const command = home + '/.local/bin/agent-ops'
  mkdirSync(home + '/.local/bin')
  symlinkSync(bin, home + '/.local/bin/fanout')
  const { path } = publish(readFileSync(dir + '/real.tar.gz'))
  expect(await update('--check')).toContain('0.2.1')
  expect(requests).toEqual([latest, latest + '.sig'])
  await update()
  expect(requests.at(-1)).toBe(path)
  expect(readlinkSync(command)).toBe(bin)
  expect(await ok(command, '--version')).toBe('agent-ops 0.2.1\n')
  for (const sub of ['', 'setup', 'account', 'update', 'doctor', 'usage', 'status']) {
    const args = sub ? [sub, '--bad'] : ['--bad']
    expect((await run(command, ...args)).out.toLowerCase()).toContain('usage: agent-ops ' + sub)
    expect((await run(bin, ...args)).out.toLowerCase()).toContain('usage: fanout ' + sub)
  }
  expect(state().hash).toBe(hash(files[latest]))
  files = {}
  await ok(command, 'update', '--rollback')
  for (const name of ['agent-ops', 'fanout'])
    expect(await ok(home + '/.local/bin/' + name, '--version')).toContain('0.2.0')
  expect(state().failed).toContain('0.2.1')
}, 20000)

test('the v0.2.5 updater only runs the new self-check before and after switching', async () => {
  mkdirSync(home + '/.local/bin')
  symlinkSync(bin, home + '/.local/bin/fanout')
  const command = home + '/.local/bin/agent-ops'
  writeFileSync(app + '/versions/0.2.0/BUILD', 'version=0.2.5\n')
  tool(['cp', '-al', build, app + '/versions/0.2.6'])
  await ok('sh', '-c', 'cd "$1" && versions/0.2.6/fanout self-check', 'sh', app)
  expect(existsSync(command)).toBe(false)
  writeFileSync(app + '/state.json', JSON.stringify({ pending: '0.2.5' }))
  await ok('sh', '-c', 'cd "$1" && ln -sfn versions/0.2.6 active && active/fanout self-check', 'sh', app)
  expect(readlinkSync(command)).toBe(bin)
})

test('a command folder that cannot be written does not fail the self-check', async () => {
  mkdirSync(home + '/.local/bin', { mode: 0o500 })
  writeFileSync(app + '/state.json', JSON.stringify({ pending: '0.2.5' }))
  await ok('sh', '-c', 'cd "$1" && active/fanout self-check', 'sh', app)
  expect(existsSync(home + '/.local/bin/agent-ops')).toBe(false)
})

test('a silent update leaves the timer instructions for the next user command', async () => {
  const command = home + '/.local/bin/agent-ops'
  mkdirSync(home + '/.local/bin')
  symlinkSync(home + '/.local/lib/agent-ops/maintenance/old/maintain.py', command)
  executable(home + '/systemctl', 'exit 0')
  writeFileSync(app + '/state.json', JSON.stringify({ pending: '0.2.5' }))
  await ok('sh', '-c', 'cd "$1" && active/fanout self-check', 'sh', app)
  expect(await ok(bin, '--version')).toContain('disable --now agent-ops-maintain.timer agent-ops-release.timer')
  expect(await ok(bin, '--version')).not.toContain('disable --now')
})

test('self-check uses the shipped library and writes nothing', async () => {
  delete env.FANOUT_NO_LAZY
  env.FANOUT_LAZY_LOG = home + '/log'
  env.FANOUT_HOME = home + '/data'
  executable(home + '/duckdb', 'echo "[{}]"')
  expect((await ok(bin, 'self-check')).trim().split('\n')).toHaveLength(1)
  renameSync(app + '/active/lib', home + '/lib')
  const result = await run(bin, 'self-check')
  expect(result.code).toBe(1)
  expect(result.out.trim().split('\n')).toHaveLength(1)
  expect(existsSync(home + '/log')).toBe(false)
  expect(existsSync(home + '/data')).toBe(false)
})

test('usage, signatures, metadata, sizes, stale releases and redirects', async () => {
  expect((await run(bin, 'update', 'auto', 'yes')).code).toBe(2)
  const refuse = async () => {
    const r = await run(bin, 'update')
    expect(r.code, r.out).toBe(1)
    expect(active()).toBe('0.2.0')
  }
  const { manifest, path, item } = release()
  const data = files[latest]
  for (const patch of [
    { product: 'x' },
    { schema: 2 },
    { commit: 'x' },
    { version: '../1' },
    { platforms: {} },
    ...[
      { name: '../file' },
      { size: 0 },
      { size: 600000001 },
      { size: item.size - 1 },
      { size: item.size + 1 },
      { sha256: '0'.repeat(64) }
    ].map((p) => ({ platforms: { [platform]: { ...item, ...p } } }))
  ]) {
    sign(Buffer.from(JSON.stringify({ ...manifest, ...patch })))
    await refuse()
  }
  sign(data, key + '2')
  await refuse()
  sign(data, key, 'agent-ops-release')
  await refuse()
  sign(data)
  files[latest] = Buffer.concat([data, Buffer.from(' ')])
  await refuse()
  files[latest] = data
  files[path][0] ^= 1
  await refuse()
  redirect = 'http://127.0.0.1:' + server.port + '/plain'
  await refuse()
  expect(requests).not.toContain('/plain')
  redirect = ''
  release('0.1.9')
  await refuse()
  release('0.2.10')
  await update()
  for (const v of ['0.2.9', '0.2.10']) {
    release(v, 'echo changed')
    expect((await run(bin, 'update')).code).toBe(1)
    expect(active()).toBe('0.2.10')
  }
}, 15000)

test('tar refuses links, special files, traversal, absolute names, duplicates and wrong roots', async () => {
  const root = 'agent-ops-0.2.1-' + platform
  for (const [entry, extra] of Object.entries({
    link: ['--transform=s|^link$|' + root + '/link|', 'link'],
    pipe: ['--transform=s|^pipe$|' + root + '/pipe|', 'pipe'],
    hardlink: [root + '/BUILD'],
    duplicate: ['--hard-dereference', root + '/BUILD'],
    oversized: ['--sparse', '--transform=s|^large$|' + root + '/large|', 'large'],
    ...Object.fromEntries(
      ['other', '/absolute', '../outside', root + '/../escape'].map((name) => [
        name,
        ['--transform=s|^file$|' + name + '|', 'file']
      ])
    )
  })) {
    release('0.2.1', '', extra)
    const r = await run(bin, 'update')
    expect(r.code, entry + r.out).toBe(1)
    expect(r.out, entry).toContain('Unsafe archive.')
    expect(active()).toBe('0.2.0')
  }
})

for (const [problem, body] of Object.entries({
  'cannot start': 'exit 126',
  hangs: 'exec sleep 60',
  'fails self-check': 'exit 1',
  'fails only after switching': 'case "$0" in active/*|*/active/*) exit 1;; esac'
})) {
  test(
    'a candidate that ' + problem + ' is refused once',
    async () => {
      const { path } = release('0.2.1', body)
      await update('auto', 'on')
      // The first check reports the failure. Later ones skip that version without an error.
      for (const code of [1, 0]) {
        expect((await run(bin, 'update', '--auto')).code).toBe(code)
        expect(active()).toBe('0.2.0')
        expect(state().failed).toContain('0.2.1')
      }
      expect(requests.filter((p) => p === path)).toHaveLength(1)
    },
    60000
  )
}

test('automatic checks are opt-in and replace the script only after a completed check', async () => {
  const original = read(script)
  release()
  await ok(script)
  expect(requests).toHaveLength(0)
  await update('auto', 'on')
  await ok(script)
  expect(active()).toBe('0.2.1')
  expect(read(script)).toBe(original)
  expect(read(app + '/skill/SKILL.md')).toBe('0.2.1')
  await ok(script)
  expect(read(script)).toContain('# 0.2.1')
  await update('auto', 'off')
  const n = requests.length
  for (let i = 0; i < 3; i++) await ok(script)
  expect(active()).toBe('0.2.1')
  expect(requests.length).toBe(n)
})

test('using fanout starts at most one check a day when no timer does', async () => {
  release('0.2.0')
  await update('auto', 'on')
  delete env.FANOUT_NO_LAZY
  env.FANOUT_LAZY_LOG = home + '/lazy'
  env.XDG_RUNTIME_DIR = home
  await ok(bin, 'status', '--brief')
  await waitFor(() => existsSync(app + '/completed') && toolLockFree())
  await ok(bin, 'status', '--brief')
  await ok(script, 'daily')
  expect(requests).toEqual([latest, latest + '.sig'])
  tool(['touch', '-d', '+3 days', app + '/daily'])
  await ok(script, 'daily')
  expect(requests).toHaveLength(4)
})

test('three consecutive updater crashes restore the old version with no working program', async () => {
  await update('auto', 'on')
  release('0.2.1', '[ "$2" != --auto ] || kill -KILL $$')
  await update()
  for (let i = 0; i < 3; i++) {
    expect(active()).toBe('0.2.1')
    await run(script)
  }
  expect(active()).toBe('0.2.0')
  expect(state().failed).toContain('0.2.1')
  expect((await run(bin, 'update', '--auto')).out).toContain('this machine went back from it')
  expect(read(app + '/skill/SKILL.md')).toBe(read(build + '/skill/SKILL.md'))
})

test('rollback works when neither the program nor Bun can start', async () => {
  release()
  await update()
  renameSync(bin, home + '/gone')
  env.PATH = '/usr/bin:/bin'
  await ok(script, 'rollback')
  expect(active()).toBe('0.2.0')
  await run(script, 'rollback')
  expect(active()).toBe('0.2.0')
})

test('an extractor keeps the lock if its parent dies', async () => {
  release()
  executable(
    home + '/tar',
    `if [ "$1" = -xzf ]; then
  kill -KILL "$PPID"
  touch "$HOME/extracting"
  for i in $(seq 100); do [ ! -f "$HOME/extracting" ] && break; sleep .05; done
  touch "$HOME/done"
fi
exec /usr/bin/tar "$@"`
  )
  const first = run(bin, 'update')
  try {
    await waitFor(() => existsSync(home + '/extracting'), 3000)
    expect(await run(bin, 'update', 'auto', 'off')).toMatchObject({ code: 1, out: 'Update busy.\n' })
  } finally {
    rmSync(home + '/extracting', { force: true })
    await first
    await waitFor(() => existsSync(home + '/done') && toolLockFree())
  }
  rmSync(home + '/tar')
  await update()
  expect(active()).toBe('0.2.1')
}, 12000)

function toolLockFree() {
  return Bun.spawnSync(['flock', '-n', app + '/lock', 'true']).exitCode === 0
}

test('no space and a second updater leave active intact', async () => {
  release()
  const limited = await run('sh', '-c', 'ulimit -f 1; exec "$0" update', bin)
  expect(limited.code).not.toBe(0)
  expect(active()).toBe('0.2.0')
  requests = []
  let resume!: () => void
  hold = new Promise((resolve) => {
    resume = resolve
  })
  const first = update()
  try {
    await waitFor(() => requests.length > 0, 3000)
    await ok(script)
    const r = await run(bin, 'update')
    expect(r.out).toMatch(/busy|already/i)
    expect(requests).toHaveLength(1)
  } finally {
    resume()
    hold = undefined
    await first
  }
  expect(active()).toBe('0.2.1')
}, 10000)

function interrupt(n: number) {
  for (const tool of ['sync', 'tar', 'ssh-keygen', 'timeout', 'mv'])
    executable(
      home + '/' + tool,
      `/usr/bin/${tool} "$@" || exit 1
echo x >>"$HOME/steps"
if [ "$(wc -l <"$HOME/steps")" = ${n} ]; then kill -KILL "$PPID"; fi`
    )
}
for (const recovery of [false, true]) {
  test(
    'kill at each durable step of ' + (recovery ? 'rollback' : 'update'),
    async () => {
      release()
      const baseline = read(build + '/skill/SKILL.md')
      for (let n = 1; n <= 16; n++) {
        if (recovery) await update()
        interrupt(n)
        const r = recovery ? await run(script, 'rollback') : await run(bin, 'update')
        for (const tool of ['sync', 'tar', 'ssh-keygen', 'timeout', 'mv']) rmSync(home + '/' + tool)
        expect(await ok(bin, '--version')).toMatch(/0\.2\.[01]/)
        if (r.code !== 0)
          expect(
            read(home + '/steps')
              .trim()
              .split('\n')
          ).toHaveLength(n)
        if (r.code === 0) {
          expect(n).toBeGreaterThan(recovery ? 8 : 12)
          return
        }
        const before = requests.length
        if (recovery && n === 1) await ok(script, 'rollback')
        else await update('auto', 'off')
        expect(requests.length).toBe(before)
        expect(state().pending).toBeFalsy()
        if (recovery) expect(active()).toBe('0.2.0')
        if (existsSync(app + '/skill/SKILL.md'))
          expect(read(app + '/skill/SKILL.md')).toBe(active() === '0.2.0' ? baseline : '0.2.1')
        if (!recovery && active() === '0.2.0' && !state().failed.length) await update()
        expect(await ok(bin, '--version')).toContain(active()!)
        rmSync(home + '/steps', { force: true })
        rmSync(app, { recursive: true })
        install()
      }
      throw new Error('too many steps')
    },
    30000
  )
}

test('a detached worker retains its executable through updates and gets pruned when done', async () => {
  const sb = sandbox().script({ 'fake/f1-a': ['ok_slow'] })
  env = { ...sb.env, ...env, FANOUT_FAKE_WORKER: join(import.meta.dir, 'helpers/fake-worker.ts'), FAKE_SLEEP_S: '3' }
  const result = await ok(bin, 'run', '--brief', sb.brief(), '--dir', sb.repo, '--kind', 'transcribe', '--detach')
  const id = result.split('\n')[0].slice(4)
  try {
    for (const v of ['0.2.1', '0.2.2', '0.2.3']) {
      release(v)
      await update()
    }
    expect(existsSync(app + '/versions/0.2.0/fanout')).toBe(true)
  } finally {
    expect(await ok(bin, 'wait', id, '--max', '10')).toContain('outcome=ok')
  }
  release('0.2.4')
  await update()
  expect(existsSync(app + '/versions/0.2.0')).toBe(false)
}, 20000)

const installer = join(import.meta.dir, '../../install.sh')
function newUser() {
  rmSync(home + '/.local', { recursive: true })
  const text = read(installer)
    .replace(
      /^KEY=.*$/m,
      `KEY='${read(key + '.pub')
        .split(' ')
        .slice(0, 2)
        .join(' ')}'`
    )
    .replace(/^BASE=.*$/m, `BASE='${server.url.origin}'`)
  writeFileSync(home + '/install.sh', text)
  // Never the real one: it would change the units of whoever runs the tests.
  executable(home + '/systemctl', `echo "$@" >>"${home}/systemctl.log"`)
  env.CURL_CA_BUNDLE = dir + '/cert'
  env.XDG_CONFIG_HOME = home + '/config'
}

test('a new user installs, updates and rolls back', async () => {
  newUser()
  release('0.2.0')
  expect(await ok('sh', 'install.sh')).toContain('Installed agent-ops 0.2.0.')
  const command = home + '/.local/bin/fanout'
  expect(readlinkSync(home + '/.local/bin/agent-ops')).toBe(bin)
  expect(await ok(command, '--version')).toBe('fanout 0.2.0\n')
  expect(state()).toMatchObject({ pending: '', highest: '0.2.0', auto: false, failed: [] })
  expect(read(home + '/systemctl.log')).toContain('enable --now agent-ops-update.timer')
  expect(read(home + '/config/systemd/user/agent-ops-update.service')).toContain('app/update.sh')
  expect(JSON.parse(read(home + '/.local/share/agent-ops/fanout/accounts.json'))).toEqual({})
  expect((await run(command, 'pick')).out).toContain('agent-ops setup')
  expect(readdirSync(app).filter((name) => name.startsWith('stage'))).toEqual([])
  expect(await ok('sh', 'install.sh')).toContain('already installed')
  release('0.2.1')
  await ok(command, 'update')
  expect(await ok(command, '--version')).toBe('fanout 0.2.1\n')
  await ok(command, 'update', '--rollback')
  expect(await ok(command, '--version')).toBe('fanout 0.2.0\n')
}, 30000)

for (const action of ['install', 'update']) {
  test(action + ' keeps the old launcher until its timer is off', async () => {
    if (action === 'install') newUser()
    release()
    const command = home + '/.local/bin/agent-ops'
    const old = home + '/.local/lib/agent-ops/maintenance/old/maintain.py'
    mkdirSync(home + '/.local/bin', { recursive: true })
    symlinkSync(old, command)
    executable(home + '/systemctl', 'case "$*" in *is-enabled*) test ! -e "$HOME/off";; esac')
    const apply = () => (action === 'install' ? ok('sh', 'install.sh') : update())
    const first = await apply()
    expect(first.match(/systemctl --user disable --now agent-ops-maintain.timer/g)).toHaveLength(1)
    expect(first).not.toContain('Next: agent-ops setup')
    expect(readlinkSync(command)).toBe(old)
    expect(await apply()).not.toContain('disable --now')
    writeFileSync(home + '/off', '')
    await apply()
    expect(readlinkSync(command)).toBe(bin)
    expect(readlinkSync(home + '/.local/bin/fanout')).toBe(bin)
  })
}

test('update leaves unrelated links alone and rollback can repair a missing link', async () => {
  release()
  const command = home + '/.local/bin/agent-ops'
  mkdirSync(home + '/.local/bin')
  symlinkSync(home + '/other/maintain.py', command)
  expect(await update()).toContain('Kept the existing ' + command)
  expect(readlinkSync(command)).toBe(home + '/other/maintain.py')
  expect(await ok(bin, '--version')).not.toContain('Kept the existing')
  rmSync(command)
  await ok(script, 'rollback')
  expect(readlinkSync(command)).toBe(bin)
  expect(readlinkSync(home + '/.local/bin/fanout')).toBe(bin)
})

test('the installer refuses what it cannot verify, and keeps an existing command', async () => {
  newUser()
  const { path, manifest } = release('0.2.0')
  const good = files[path]
  const refused = async (reason: string) => {
    const { code, out } = await run('sh', 'install.sh')
    expect(code).toBe(1)
    expect(out).toContain(reason)
    expect(existsSync(app + '/active')).toBe(false)
  }
  files[path] = Buffer.concat([good, Buffer.from('x')])
  await refused('does not match')
  files[path] = good
  const bytes = Buffer.from(JSON.stringify(manifest))
  sign(bytes, key + '2')
  await refused('signature is not valid')
  sign(bytes, key, 'agent-ops-release')
  await refused('signature is not valid')
  sign(Buffer.from(JSON.stringify({ ...manifest, platforms: {} })))
  await refused('no download for')
  release('0.2.0', 'exit 1')
  await refused('does not run on this machine')
  release('0.2.0')
  mkdirSync(home + '/.local/bin', { recursive: true })
  executable(home + '/.local/bin/agent-ops', 'echo other')
  executable(home + '/.local/bin/fanout', 'echo mine')
  expect(await ok('sh', 'install.sh')).toContain('Kept the existing')
  expect(await ok(home + '/.local/bin/fanout')).toBe('mine\n')
  expect(await ok(home + '/.local/bin/agent-ops')).toBe('other\n')
}, 30000)

test('the program, the installer and the workflow use the same public key', () => {
  const root = join(import.meta.dir, '../..')
  const keys = ['install.sh', 'fanout/install/compile.ts', '.github/workflows/release.yml'].map(
    (file) => read(join(root, file)).match(/ssh-ed25519 [\w+/]+/)?.[0]
  )
  expect(keys[0]).toBeTruthy()
  expect(new Set(keys).size).toBe(1)
})

test('a version that failed for a local reason can be tried again by hand', async () => {
  release('0.2.1')
  await ok('sh', '-c', `mkdir -p "${home}/.config/agent-ops" && echo broken >"${home}/.config/agent-ops/catalog.csv"`)
  writeFileSync(app + '/state.json', '{"pending":"","highest":"","hash":"","auto":true,"failed":["0.2.1"]}')
  expect((await run(bin, 'update', '--auto')).out).toContain('this machine went back from it')
  expect(active()).toBe('0.2.0')
  await update()
  expect(active()).toBe('0.2.1')
  expect(state().failed).toEqual([])
})

test('an empty state file, as after a power cut, does not stop updates or rollback', async () => {
  release('0.2.1')
  writeFileSync(app + '/state.json', '')
  await update()
  expect(active()).toBe('0.2.1')
  writeFileSync(app + '/state.json', '')
  await ok(script, 'rollback')
  expect(active()).toBe('0.2.0')
  expect(state().failed).toEqual(['0.2.1'])
})

test('running the installer again repairs what was cut off', async () => {
  newUser()
  release('0.2.0')
  await ok('sh', 'install.sh')
  const command = home + '/.local/bin/fanout'
  rmSync(command)
  rmSync(home + '/config', { recursive: true })
  rmSync(home + '/.local/share/agent-ops/fanout/accounts.json')
  await ok('sh', 'install.sh')
  expect(await ok(command, '--version')).toBe('fanout 0.2.0\n')
  expect(existsSync(home + '/config/systemd/user/agent-ops-update.timer')).toBe(true)
  expect(existsSync(home + '/.local/share/agent-ops/fanout/accounts.json')).toBe(true)
  for (const file of ['active/fanout', 'state.json', 'update.sh']) {
    rmSync(app + '/' + file)
    writeFileSync(app + '/' + file, '')
    expect(await ok('sh', 'install.sh')).toContain('Installed agent-ops 0.2.0.')
    expect(await ok(command, '--version')).toBe('fanout 0.2.0\n')
  }
  const { manifest } = release('0.2.0')
  files['/download/v0.1.9/release.json'] = Buffer.from(JSON.stringify(manifest))
  files['/download/v0.1.9/release.json.sig'] = files[latest + '.sig']
  rmSync(app + '/active')
  expect((await run('sh', 'install.sh', '0.1.9')).out).toContain('asked for 0.1.9')
}, 30000)

test('naming a version replaces an install whose updater is broken', async () => {
  newUser()
  release('0.2.0', '[ "$1" != update ] || exit 42')
  await ok('sh', 'install.sh')
  const bad = app + '/active/fanout'
  expect((await run(bad, 'update')).code).toBe(42)
  mkdirSync(app + '/stage.killed')
  release('0.2.1')
  files['/download/v0.2.1/release.json'] = files[latest]
  files['/download/v0.2.1/release.json.sig'] = files[latest + '.sig']
  expect(await ok('sh', 'install.sh')).toContain('already installed')
  expect(await ok('sh', 'install.sh', '0.2.1')).toContain('Installed agent-ops 0.2.1.')
  expect(await ok(bad, 'update')).toBe('Already up to date.\n')
  expect(readdirSync(app).filter((name) => name.startsWith('stage'))).toEqual([])
  expect((await run('sh', 'install.sh', '1.0')).out).toContain('usage')
}, 30000)

test('a damaged version does not replace the recovery script, and updates are private', async () => {
  release('0.2.1')
  const damaged = app + '/versions/0.2.0/update.sh'
  for (const damage of [() => writeFileSync(damaged, ''), () => {}]) {
    rmSync(damaged, { force: true })
    damage()
    expect(await update('--check')).toContain('0.2.1 is available')
    expect(read(script)).toBe(read(build + '/update.sh'))
  }
  await ok('sh', '-c', `umask 000; "${bin}" update`)
  expect(statSync(app + '/state.json').mode & 0o077).toBe(0)
  expect(statSync(app + '/versions/0.2.1').mode & 0o077).toBe(0)
})

// Last, because it stops the server.
test('a network outage never counts as an updater crash', async () => {
  release()
  await update('auto', 'on')
  await update()
  await server.stop(true)
  for (let i = 0; i < 3; i++) {
    await run(script)
    expect(existsSync(app + '/completed')).toBe(true)
  }
  expect(active()).toBe('0.2.1')
  expect((await run(bin, 'update')).code).toBe(1)
})
