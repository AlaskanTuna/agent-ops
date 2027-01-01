import * as fs from 'node:fs'
import { basename, dirname } from 'node:path'
import { appDir } from './paths'
import { buildVersion } from './build'
import { commandName, programDir } from './self'
// @ts-expect-error Bun inlines the recovery script in the executable.
import recovery from '../install/update.sh' with { type: 'text' }

declare const RELEASE_KEY: string, RELEASE_BASE: string
const limit = 600_000_000
const versionPattern = /^(0|[1-9]\d{0,8})(\.(0|[1-9]\d{0,8})){2}$/
const compare = (a: string, b: string) => a.localeCompare(b, 'en', { numeric: true })
const read = (file: string) => fs.readFileSync(file, 'utf8')
const remove = (file: string) => fs.rmSync(file, { recursive: true, force: true })
class Refusal extends Error {}
function check(ok: unknown, message: string): asserts ok {
  if (!ok) throw new Refusal(message)
}

async function download(path: string, file: string, max = 262144, seconds = 30) {
  let url = new URL(RELEASE_BASE + path)
  const signal = AbortSignal.timeout(seconds * 1000)
  for (let i = 0; i < 6; i++) {
    check(url.protocol === 'https:', 'HTTPS is required.')
    const response = await fetch(url, { signal, redirect: 'manual', decompress: false })
    const next = response.headers.get('location')
    if (next && response.status >= 300 && response.status < 400) {
      await response.body?.cancel()
      url = new URL(next, url)
      continue
    }
    check(response.status === 200 && response.body, 'Download failed.')
    const digest = new Bun.CryptoHasher('sha256')
    for await (const chunk of response.body) {
      max -= chunk.length
      check(max >= 0, 'Download too large.')
      fs.appendFileSync(file, chunk)
      digest.update(chunk)
    }
    return digest.digest('hex')
  }
  throw new Refusal('Too many redirects.')
}

function run(cmd: string[], stdin?: Buffer | number) {
  const p = Bun.spawnSync(cmd, { stdin, env: { ...process.env, LC_ALL: 'C', TAR_OPTIONS: '' } })
  check(p.exitCode === 0, `${cmd[0]} failed.`)
  return p.stdout.toString()
}

async function latest() {
  const path = '/latest/download/release.json'
  const hash = await download(path, 'stage/manifest')
  const bytes = fs.readFileSync('stage/manifest')
  await download(path + '.sig', 'stage/signature')
  fs.writeFileSync('stage/signers', 'agent-ops ' + RELEASE_KEY + '\n')
  const verify = ['ssh-keygen', '-Y', 'verify', '-f', 'stage/signers', '-I', 'agent-ops', '-n', 'agent-ops-app']
  run([...verify, '-s', 'stage/signature'], bytes)
  const { product, schema, version, commit, platforms } = JSON.parse(bytes.toString()) ?? {}
  const platform = 'linux-' + process.arch
  const item = platforms?.[platform]
  check(
    product === 'agent-ops' &&
      schema === 1 &&
      typeof version === 'string' &&
      versionPattern.test(version) &&
      typeof commit === 'string' &&
      /^[0-9a-f]{40}$/.test(commit) &&
      typeof item?.name === 'string' &&
      /^[\w.-]+\.tar\.gz$/.test(item.name) &&
      Number.isSafeInteger(item.size) &&
      item.size > 0 &&
      item.size <= limit &&
      typeof item.sha256 === 'string' &&
      /^[0-9a-f]{64}$/.test(item.sha256),
    'Invalid release.'
  )
  return { version, item, hash, top: `agent-ops-${version}-${platform}` }
}

function extract(top: string, fd: number) {
  const list = run(['tar', '--numeric-owner', '--quoting-style=escape', '-tvzPf', 'stage/archive'], fd)
  const paths = new Set<string>()
  let total = 0
  for (const line of list.trimEnd().split('\n')) {
    const match = /^([-d])\S+\s+\d+\/\d+\s+(\d+)\s+\S+ \S+ ([\w./-]+)$/.exec(line)
    const path = match?.[3].replace(/\/$/, '') ?? ''
    check(
      match &&
        path.split('/')[0] === top &&
        !/(^|\/)\.{0,2}(\/|$)/.test(path) &&
        !paths.has(path) &&
        (total += Number(match[2])) <= limit,
      'Unsafe archive.'
    )
    paths.add(path)
  }
  run(['tar', '-xzf', 'stage/archive', '--no-same-owner', '--no-same-permissions', '-C', 'stage'], fd)
}

function liveVersions() {
  const live = new Set<string>()
  for (const pid of fs.readdirSync('/proc')) {
    if (!/^\d+$/.test(pid)) continue
    try {
      live.add(dirname(fs.readlinkSync('/proc/' + pid + '/exe')))
    } catch {
      /* Other users and finished processes. */
    }
  }
  return live
}

function save(state: object) {
  fs.writeFileSync('state.next', JSON.stringify(state))
  run(['sync', 'state.next'])
  fs.renameSync('state.next', 'state.json')
  run(['sync', '.'])
}

function link(name: string, target: string) {
  remove(name + '.next')
  fs.symlinkSync('versions/' + target, name + '.next')
  fs.renameSync(name + '.next', name)
  run(['sync', '.'])
}

function replace(from: string, to: string) {
  // A damaged version must not damage the copy that can undo it.
  if (!fs.existsSync(from) || !fs.statSync(from).size) return
  if (fs.existsSync(to) && read(from) === read(to)) return
  fs.copyFileSync(from, to + '.next')
  run(['sync', to + '.next'])
  fs.renameSync(to + '.next', to)
}

function load() {
  // The same values as in update.sh, for a file that is missing, damaged, or emptied by a power cut.
  const fresh = { pending: '', highest: '', hash: '', auto: false, failed: [] as string[] }
  try {
    const state = JSON.parse(read('state.json'))
    return state && typeof state === 'object' && !Array.isArray(state) ? { ...fresh, ...state } : fresh
  } catch {
    return fresh
  }
}

// v0.2.5 runs the new program only for self-check, once before and once after switching.
export function finishUpgrade() {
  if (process.cwd() === appDir() && load().pending && programDir() === fs.realpathSync('active'))
    try {
      repairLinks(true)
    } catch {
      // A link says nothing about this version. The hourly check tries again.
    }
}

function repairLinks(silent: boolean) {
  const message = run(['sh', '-c', recovery, 'update.sh', 'links']).trim()
  const shown = fs.existsSync('link-shown') ? read('link-shown') : ''
  // The hourly check says it once. An update by hand always does.
  if (message && (!silent || message !== shown)) fs.writeFileSync('link-notice', message)
  fs.writeFileSync('link-shown', message)
  if (!silent) showLinkNotice()
}

export function showLinkNotice() {
  const path = appDir() + '/link-notice'
  try {
    if (!fs.lstatSync(path, { throwIfNoEntry: false })?.isFile()) return
    const message = read(path)
    fs.unlinkSync(path)
    console.error(message)
  } catch {
    // Another command may have shown it.
  }
}

async function locked(mode: string, fd: number) {
  let state = load()
  const restore = () => run(['sh', 'update.sh', 'rollback'], fd)
  if (state.pending || mode === '--rollback') {
    const restored = restore().trim()
    if (!mode.startsWith('auto ')) return restored
    state = load()
  }
  if (mode.startsWith('auto ')) {
    state.auto = mode === 'auto on'
    save(state)
    return 'Automatic updates are ' + mode.slice(5) + '.'
  }
  if (mode === '--auto' && !state.auto) return 'Automatic updates are off.'
  remove('stage')
  fs.mkdirSync('stage')
  const { version, item, top, hash: digest } = await latest()
  const current = buildVersion('active')
  check(compare(version, current) >= 0 && compare(version, state.highest) >= 0, 'Older release refused.')
  check(version !== state.highest || state.hash === digest, 'Release changed.')
  // A person may try again: the cause can be this machine, such as a power cut.
  if (mode === '--auto' && state.failed.includes(version))
    return `Skipped ${version}: this machine went back from it. To try it again: agent-ops update`
  if (version === current || mode === '--check') {
    if (state.highest !== version) save({ ...state, highest: version, hash: digest })
    return version === current ? 'Already up to date.' : `Version ${version} is available.`
  }
  const sum = await download('/download/v' + version + '/' + item.name, 'stage/archive', item.size, 700)
  check(fs.statSync('stage/archive').size === item.size && sum === item.sha256, 'Archive does not match.')
  extract(top, fd)
  const dir = 'versions/' + version
  const old = basename(fs.realpathSync('active'))
  check(
    buildVersion('stage/' + top) === version &&
      fs.existsSync('stage/' + top + '/update.sh') &&
      fs.existsSync('stage/' + top + '/skill/SKILL.md'),
    'Incomplete release.'
  )
  if (fs.existsSync(dir)) {
    check(
      !liveVersions().has(fs.realpathSync(dir)) && old !== version && !fs.lstatSync(dir).isSymbolicLink(),
      'Version in use.'
    )
    remove(dir)
  }
  fs.renameSync('stage/' + top, dir)
  run(['sync', '-f', '.'])
  const test = (path: string) =>
    Bun.spawnSync(['timeout', '-k', '1', '20', path + '/fanout', 'self-check'], { stdin: fd }).exitCode === 0
  state.highest = version
  state.hash = digest
  // A crash before the second self-check commits leaves the candidate quarantined.
  const others = state.failed.filter((v: string) => v !== version)
  state.failed = [...others, version]
  const ready = test(dir)
  save({ ...state, pending: ready ? old : '' })
  check(ready, 'Self-check failed.')
  try {
    link('previous', old)
    link('active', version)
    fs.mkdirSync('skill', { recursive: true })
    replace('active/skill/SKILL.md', 'skill/SKILL.md')
    run(['sync', '-f', '.'])
    check(test('active'), 'Self-check failed.')
    remove('misses')
    save({ ...state, failed: others })
  } catch (error) {
    restore()
    throw error
  }
  const live = liveVersions()
  const versions = fs.readdirSync('versions').filter((v) => versionPattern.test(v))
  for (const v of versions.sort(compare).reverse().slice(3)) {
    if (v !== old && v !== version && !live.has(process.cwd() + '/versions/' + v)) remove('versions/' + v)
  }
  return `Updated to ${version}.`
}

export async function update(args: string[]) {
  const mode = args.join(' ')
  if (
    !['', '--check', '--rollback', '--auto', 'auto on', 'auto off'].includes(mode) ||
    args.length !== (mode ? mode.split(' ').length : 0)
  ) {
    console.error(`Usage: ${commandName} update [--check|--rollback|auto on|auto off]`)
    return 2
  }
  let fd: number | undefined
  process.umask(0o077)
  try {
    if (mode !== '--rollback' && !mode.startsWith('auto '))
      check(typeof RELEASE_KEY !== 'undefined' && RELEASE_KEY, 'Updates are not set up in this build.')
    if (mode.startsWith('auto ')) fs.mkdirSync(appDir(), { recursive: true })
    process.chdir(appDir())
    // flock locks the open file description. Keeping that descriptor across sh and Bun survives either parent dying.
    fd = fs.readlinkSync('/proc/self/fd/0') === process.cwd() + '/lock' ? 0 : fs.openSync('lock', 'a')
    const lock = Bun.spawnSync(['flock', '-n', '0'], { stdin: fd }).exitCode
    check(lock === 0 || lock === 1, 'Cannot lock updates.')
    let completed = false
    try {
      const result = lock ? 'Update busy.' : await locked(mode, fd)
      if (!lock && (mode === '' || mode === '--auto')) repairLinks(mode === '--auto')
      console.log(result)
      completed = true
    } catch (error) {
      completed =
        error instanceof Refusal || error instanceof SyntaxError || (error instanceof Error && 'code' in error)
      throw error
    } finally {
      if (!lock) remove('stage')
      if (completed && mode === '--auto') fs.writeFileSync('completed', '')
    }
    if (!lock && ['', '--auto', '--check'].includes(mode) && programDir() === fs.realpathSync('active'))
      replace('active/update.sh', 'update.sh')
    return lock && mode !== '--auto' ? 1 : 0
  } catch (error) {
    console.error(error instanceof Refusal ? error.message : 'Update failed.')
    return 1
  } finally {
    if (fd) fs.closeSync(fd)
  }
}
