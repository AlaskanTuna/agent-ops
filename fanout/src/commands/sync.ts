import { existsSync, readFileSync, mkdtempSync, rmSync, renameSync, chmodSync, lstatSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import * as p from '@clack/prompts'
import { wrap } from '../setup/screen'
import { checks, settingsSecret } from '../sync/checks'
import { encode, type JoinCode } from '../sync/code'
import { settingsId } from '../sync/settings'
import { scan, catalogId, itemKind } from '../sync/items'
import { writeDurable } from '../durable'
import { nowMs } from '../clock'
import { accept, undo, publish, type Result } from '../sync/publish'
import { address, Repo } from '../sync/repo'
import {
  access,
  answer,
  Cancelled,
  clean,
  command,
  gh,
  github,
  deploy,
  failure,
  report,
  removalWarning,
  syncLines
} from '../sync/screens'
import { locked, stateDir, checkParent, ensureDir, personalVersions, readState } from '../sync/state'
import { timer } from '../sync/timer'
import { makeKey, publicKey } from '../sync/trust'
import { SyncError } from '../sync/types'
import { current, folders, save, receive } from './join'

function published(): JoinCode {
  const setup = current()!
  const identity = { setup: setup.setup, key: setup.key, address: setup.address, publicKey: setup.publicKey }
  if (setup.role === 'receiver') {
    const seen = readState('seen')?.[setup.setup]?.[setup.key]
    if (!seen || seen.revision !== readState('active')?.manifest.revision)
      throw new SyncError('No verified setup. Run agent-ops sync now.')
    return { ...identity, revision: seen.revision, hash: seen.hash }
  }
  const path = join(stateDir(), 'source.json')
  if (existsSync(path)) {
    const { manifest, hash } = JSON.parse(readFileSync(path, 'utf8'))
    if (manifest?.key === setup.key && manifest.setup === setup.setup && hash)
      return { ...identity, revision: manifest.revision, hash }
  }
  throw new SyncError('Nothing published yet. Run agent-ops sync now.')
}

function result(r: Result) {
  const held = Object.entries(r.held).map(([id, f]) =>
    clean(id + ' (' + f.rule + ' in ' + f.file.replace(id + '/', '') + ')')
  )
  const removed = r.removed.map(clean).sort()
  const pending = r.state === 'held' ? removed : (r.pendingRemovals ?? []).map(clean).sort()
  const omitted = Object.entries(r.omitted).map(([id, why]) => clean('Left out: ' + id + ' (' + why + ')'))
  if (pending.length) held.push(removalWarning(pending))
  report({ held, removed: pending, omitted, risks: [], failed: undefined, problem: undefined })
  const summary = {
    published: 'Setup shared.',
    waiting: 'Waiting for edits to settle.',
    current: 'Up to date.',
    held: 'Sharing held. Check agent-ops sync.'
  }[r.state]
  return {
    state: r.state,
    revision: r.revision,
    omitted,
    held,
    removed,
    message:
      summary +
      (held.length ? ' ' + held.length + ' held: ' + held.join(', ') : '') +
      (r.state === 'published' && removed.length ? ' ' + removed.length + ' removed: ' + removed.join(', ') : '')
  }
}

const existingSetup =
  'Run agent-ops sync init --new-key on a machine that joined, or run agent-ops sync init <address> with a new private repository.'

async function init(url: string | undefined, args: string[], interactive: boolean) {
  const prior = current()
  const replacing = args.includes('--new-key')
  if (prior && !replacing)
    throw new SyncError(
      'This machine is a ' +
        prior.role +
        '. Run agent-ops sync init on an unset machine or agent-ops sync init --new-key to replace a lost source.'
    )
  if (!prior && replacing)
    throw new SyncError('No verified setup here. Run agent-ops sync init --new-key on a machine that joined.')
  if (prior && url && url !== prior.address)
    throw new SyncError('Use the current repository address. Run agent-ops sync init --new-key without an address.')
  url ??= prior?.address
  let create = false
  if (!url && gh('auth', 'status', '--hostname', 'github.com') !== undefined) {
    create = interactive
      ? await answer(
          p.select({
            message: 'Where do you want to share?',
            options: [
              { value: true, label: 'Create a private GitHub repository' },
              { value: false, label: 'Enter a Git address' }
            ]
          })
        )
      : true
    if (create) {
      const owner = gh('api', 'user', '--jq', '.login')
      if (!owner || !/^[\w-]+$/.test(owner)) throw new SyncError('Cannot find your GitHub account. Run gh auth login.')
      url = 'git@github.com:' + owner + '/agent-ops-setup.git'
    }
  }
  if (!url && interactive) url = await answer(p.text({ message: 'Private Git repository address' }))
  if (!url) throw new SyncError('No private repository. Run agent-ops sync init <address> or gh auth login.')
  const repo = github(address(url))
  const privacy = repo && !create ? gh('repo', 'view', repo, '--json', 'isPrivate', '--jq', '.isPrivate') : 'true'
  const warning =
    privacy === 'true' ? '' : 'Could not verify that this GitHub repository is private. Check it before sharing.'
  if (privacy === 'false')
    throw new SyncError('This GitHub repository is public. Run agent-ops sync init with a private repository.')
  const target = prior?.address ?? (repo ? 'git@github.com:' + repo + '.git' : url)
  const paths = folders()
  const { items, omitted, read } = scan(paths.home)
  const ids = Object.keys(items)
  const findings = checks(
    paths.home,
    items,
    ids.filter((id) => id !== catalogId && id !== settingsId),
    false
  )
  if (items[settingsId] && settingsSecret((await read(settingsId, [''])).get('')!.toString()))
    findings[settingsId] = { rule: 'possible secret', file: settingsId }
  const lines = [
    (create ? 'Create private repository ' : 'Share through ') + clean(target),
    ...(warning ? [warning] : []),
    ...ids.map((id) => {
      const problem = findings[id]
      return clean(
        problem
          ? 'Held: ' + id + ' (' + problem.rule + ')'
          : id + (itemKind(id) === 'skill' ? ' (can run commands)' : '')
      )
    }),
    ...Object.entries(omitted).map(([id, why]) => clean('Left out: ' + id + ' (' + why + ')')),
    'Logins, permissions, billing and local notes stay here. Sign in on each machine.',
    'Later edits reach the other machines automatically.'
  ]
  if (prior)
    lines.push(
      'This machine becomes the source. Run agent-ops join with the new code on every other machine. Until then they trust the old key.'
    )
  if (interactive) {
    p.note(lines.map((s) => wrap(s)).join('\n'), 'Shared setup')
    if (!(await answer(p.confirm({ message: 'Start sharing?', initialValue: false })))) throw new Cancelled()
  } else if (!args.includes('--share'))
    return { message: lines.join('\n') + '\nRun agent-ops sync init again with --share to start.', applied: false }
  if (prior?.role === 'receiver') await receive('now', '')
  function started(publishResult: Result, schedule: string) {
    const r = result(publishResult)
    const value = encode(published())
    return {
      ...r,
      code: value,
      message: (warning ? warning + ' ' : '') + r.message + ' Sync runs ' + schedule + '.\nfanout join ' + value
    }
  }
  if (prior?.previous) {
    const source = JSON.parse(readFileSync(join(paths.state, 'source.json'), 'utf8'))
    if (source.manifest?.key === prior.previous.key)
      return locked(async () => started(await publish({ ...paths, now: true }), timer(true)))
  }
  const temp = mkdtempSync(join(tmpdir(), 'agent-ops-init-'))
  try {
    const git = makeKey(join(temp, 'git'))
    const signer = makeKey(join(temp, 'sign'))
    if (create && gh('repo', 'create', repo!, '--private') === undefined)
      throw new SyncError(
        'Cannot create the private repository. Check gh auth status. It may already exist. ' + existingSetup
      )
    try {
      await access(target, git, true, interactive)
    } catch (error) {
      if (warning && error instanceof SyncError) throw new SyncError(warning + ' ' + error.message)
      throw error
    }
    if (!prior && !create) {
      const remote = new Repo({ home: paths.home, state: temp, config: temp, address: target })
      const head = remote.fetch(true)
      if (head && remote.has(head, 'setup.json'))
        throw new SyncError('This repository already has a setup. ' + existingSetup)
    }
    return await locked(async () => {
      if (JSON.stringify(current()) !== JSON.stringify(prior))
        throw new SyncError('Another setup started. Run agent-ops sync.')
      if (readState('journal')) throw new SyncError('An update was interrupted. Run agent-ops sync now and retry.')
      const previous = prior ? published() : undefined
      const setup = {
        role: 'source' as const,
        address: target,
        setup: previous?.setup ?? crypto.randomUUID(),
        key: (previous?.key ?? 0) + 1,
        publicKey: signer,
        ...(previous ? { previous } : {})
      }
      let schedule = ''
      function activate() {
        checkParent(join(paths.config, 'git'))
        ensureDir(paths.config)
        chmodSync(paths.config, 0o700)
        for (const name of ['sign', 'sign.pub', 'git.pub', 'git'])
          writeDurable(join(paths.config, name), readFileSync(join(temp, name), 'utf8'))
        schedule = timer(true)
        save(setup)
      }
      if (!prior) activate()
      const initial = prior ? { setup, activate } : undefined
      const publishedSetup = await publish({ ...paths, config: temp, now: true, initial })
      return started(publishedSetup, schedule)
    })
  } finally {
    rmSync(temp, { recursive: true, force: true })
  }
}

function leave() {
  const { home, state, config } = folders()
  timer(false)
  ensureDir(join(state, 'backups'))
  const backup = mkdtempSync(join(state, 'backups/leave-'))
  function move(path: string, id: string) {
    checkParent(path)
    if (!lstatSync(path, { throwIfNoEntry: false })) return
    const to = join(backup, id)
    ensureDir(dirname(to))
    renameSync(path, to)
  }
  move(join(home, catalogId), catalogId)
  move(join(home, settingsId), settingsId)
  for (const name of ['git', 'git.pub', 'sign', 'sign.pub']) move(join(config, name), 'keys/' + name)
  for (const name of [
    'active.json',
    'settings-state.json',
    'source.json',
    'repo.git',
    'notice.json',
    'alerts.json',
    'setup.json'
  ])
    move(join(state, name), name)
  return { backup, message: 'Left the setup. Your files stay here. The shared model list is off. Backup: ' + backup }
}

async function run(action: string, arg: string, auto: boolean, dropEdits: boolean) {
  const setup = current()
  if (!setup) {
    if (!action || auto)
      return { message: 'Sync is off. Run agent-ops sync init or agent-ops join <code>.', role: null }
    throw new SyncError('Sync is off. Run agent-ops sync init or agent-ops join <code>.')
  }
  const { role, paused = false } = setup
  if (auto && paused) return { message: '' }
  if (!action) {
    const notices = syncLines(nowMs(), true)
    const { held = [], removed = [] } = report({ risks: [] })
    const versions = personalVersions()
    if (role === 'receiver' || versions)
      notices.push(`Kept ${versions} of your versions in ~/.local/share/agent-ops/sync/backups/`)
    return {
      role,
      held,
      removed,
      paused,
      notices,
      message: ['This machine is a ' + role + '. Sync is ' + (paused ? 'paused.' : 'on.'), ...notices].join('\n')
    }
  }
  if (['pause', 'resume', 'leave'].includes(action))
    return locked(() => {
      if (action === 'leave') {
        const source = join(stateDir(), 'source.json')
        if (readState('journal') || (existsSync(source) && JSON.parse(readFileSync(source, 'utf8')).undo))
          throw new SyncError('An update was interrupted. Run agent-ops sync now before agent-ops sync leave.')
        return leave()
      }
      const paused = action === 'pause'
      save({ ...setup, paused })
      const schedule = timer(!paused)
      return {
        paused,
        message: paused ? 'Sync paused. Run agent-ops sync resume to restart.' : 'Sync runs ' + schedule + '.'
      }
    })
  if (role === 'receiver') {
    if (!['now', 'take', 'keep'].includes(action))
      throw new SyncError('This is a receiver. Run agent-ops sync ' + action + ' on the source.')
    return receive(action, arg)
  }
  if (['take', 'keep'].includes(action))
    throw new SyncError('This is the source. Run agent-ops sync ' + action + ' on a receiver.')
  if (action === 'code') {
    const value = encode(published())
    return { code: value, message: 'agent-ops join ' + value }
  }
  if (action === 'allow') {
    const repo = github(setup.address)
    let key
    try {
      key = publicKey(arg)
    } catch {
      throw new SyncError('Invalid public key. Paste the full agent-ops sync allow command from the receiver.')
    }
    if (!repo || !deploy(repo, key))
      throw new SyncError(
        'Cannot grant read access. Add the public key on the repository host, then run agent-ops join <code>.'
      )
    return { message: 'Read access granted. Continue on the receiver.' }
  }
  return locked(async () => {
    const paths = folders()
    if (action === 'ok') return result(await accept(arg, paths))
    if (action === 'undo') {
      const restored = await undo(paths, { dropEdits })
      const out = result(restored)
      return { ...out, backup: restored.backup, message: out.message + ' Backup: ' + restored.backup }
    }
    return result(await publish({ ...paths, now: !auto }))
  })
}

export async function sync(args: string[]) {
  if (args.includes('--auto') && args.every((a) => ['--auto', '--json'].includes(a))) {
    if (process.env.FANOUT_DEPTH) return 0
    try {
      await run('now', '', true, false)
    } catch (err) {
      try {
        failure(err)
      } catch {
        return 1
      }
    }
    return 0
  }
  return command(args, async (interactive) => {
    const [action = '', ...values] = args.filter((a) => !a.startsWith('--'))
    const options = [
      '--json',
      ...(action === 'init' ? ['--share', '--yes', '--new-key'] : action === 'undo' ? ['--drop-edits'] : [])
    ]
    const expected = ['ok', 'take', 'keep', 'allow'].includes(action) ? 1 : 0
    if (
      !['', 'init', 'code', 'now', 'undo', 'ok', 'allow', 'take', 'keep', 'pause', 'resume', 'leave'].includes(
        action
      ) ||
      args.some((a) => a.startsWith('--') && !options.includes(a)) ||
      (action === 'init' ? values.length > 1 : action === 'allow' ? !values.length : values.length !== expected)
    )
      throw new SyncError(
        'Invalid sync command. Run agent-ops sync [init|code|now|undo|ok|allow|take|keep|pause|resume|leave].'
      )
    if (action === 'init') return init(values[0], args, interactive)
    try {
      return await run(action, values.join(' '), false, args.includes('--drop-edits'))
    } catch (error) {
      if (action === 'now' && existsSync(join(stateDir(), 'setup.json'))) failure(error)
      throw error
    }
  })
}
