import { existsSync, mkdirSync, readdirSync, rmSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { writeDurable } from '../durable'
import { fileLimit, manifestLimit, totalLimit } from './items'
import { SyncError, type Mode } from './types'

const github = 'github.com ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl'
const branch = 'refs/heads/main'
const quote = (s: string) => "'" + s.replaceAll("'", "'\\''") + "'"
const fail = (op: string) => new SyncError('Git ' + op + ' failed. Check repository access and run agent-ops sync now.')

export function address(value: unknown): string {
  if (typeof value === 'string' && !/[\p{Cc}\\]/u.test(value)) {
    if (isAbsolute(value) || /^git@[a-z0-9][\w.-]*:(?!:)[^\s]+$/.test(value)) return value
    if (value.startsWith('https://') && !/^https:\/\/github\.com(?::\d+)?\//i.test(value))
      throw new SyncError('HTTPS is supported only for GitHub. Use an SSH address for other hosts.')
    if (/^(https:\/\/|ssh:\/\/(?:[\w.]+@)?)[a-z0-9][\w.-]*(?::\d+)?\/[^\s?#]+$/.test(value) && URL.canParse(value))
      return value
  }
  throw new SyncError(
    'Invalid repository address. Run agent-ops sync init with a repository path or URL without a password.'
  )
}

export interface Folders {
  home: string
  state: string
  config: string
}
interface Entry {
  name: string
  path?: string
  mode?: Mode
}

export class Repo {
  private dir: string
  private url: string
  private env: Record<string, string>
  private args = [
    'git',
    '-c',
    'core.hooksPath=/dev/null',
    '-c',
    'core.attributesFile=/dev/null',
    '-c',
    'core.autocrlf=false',
    '-c',
    'commit.gpgSign=false',
    '-c',
    'credential.helper=',
    '-c',
    'gc.auto=0'
  ]
  constructor({ home, state, config, address: url }: Folders & { address: string }) {
    this.url = address(url)
    this.dir = join(state, 'repo.git')
    const host = url.startsWith('git@')
      ? url.slice(4).split(':')[0]
      : url.startsWith('ssh://')
        ? new URL(url).hostname
        : ''
    let hosts = join(home, '.ssh/known_hosts')
    try {
      mkdirSync(this.dir, { recursive: true, mode: 0o700 })
      if (host.toLowerCase() === 'github.com') {
        hosts = join(state, 'github_hosts')
        writeDurable(hosts, github + '\n')
      }
    } catch {
      throw fail('cache setup')
    }
    const ssh =
      'ssh -F /dev/null -o IdentitiesOnly=yes -o BatchMode=yes -o StrictHostKeyChecking=yes -o ConnectTimeout=10 -o GlobalKnownHostsFile=/dev/null -o ' +
      quote('UserKnownHostsFile=' + hosts) +
      ' -i ' +
      quote(join(config, 'git'))
    this.env = {
      HOME: home,
      PATH: '/usr/bin:/bin',
      LC_ALL: 'C',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_ATTR_NOSYSTEM: '1',
      GIT_TERMINAL_PROMPT: '0',
      GIT_NO_REPLACE_OBJECTS: '1',
      GIT_SSH_COMMAND: ssh,
      GIT_ALLOW_PROTOCOL: 'file:https:ssh',
      GIT_AUTHOR_NAME: 'Agent Ops',
      GIT_AUTHOR_EMAIL: 'sync@localhost',
      GIT_COMMITTER_NAME: 'Agent Ops',
      GIT_COMMITTER_EMAIL: 'sync@localhost'
    }
    if (!existsSync(join(this.dir, 'HEAD'))) this.git(['init', '--bare', '--template=', '.'])
  }
  private git(args: string[], input?: string): string {
    try {
      const result = Bun.spawnSync([...this.args, ...args], {
        cwd: this.dir,
        env: this.env,
        stdin: input === undefined ? 'ignore' : Buffer.from(input),
        timeout: args[0] === 'fetch' || args[0] === 'push' ? 600000 : 120000
      })
      if (result.success) return result.stdout.toString()
      if (result.stderr.includes('Host key verification failed'))
        throw new SyncError('Unknown SSH host key. Verify the host with ssh before running agent-ops sync now.')
    } catch (e) {
      if (e instanceof SyncError) throw e
    }
    throw fail(args[0])
  }

  fetch(source = false): string | undefined {
    try {
      rmSync(join(this.dir, 'shallow.lock'), { force: true })
    } catch {
      throw fail('shallow lock cleanup')
    }
    const depth = source ? (existsSync(join(this.dir, 'shallow')) ? ['--unshallow'] : []) : ['--depth=1']
    try {
      this.git(['fetch', '--no-tags', '--no-recurse-submodules', ...depth, '--', this.url, branch])
    } catch (e) {
      if (source && !this.git(['ls-remote', '--heads', '--', this.url, branch]).trim()) return undefined
      throw e
    }
    const head = this.git(['rev-parse', 'FETCH_HEAD']).trim()
    // Git offers what it has by its refs. Without one, every fetch downloads the whole setup again.
    this.pin('fetched', head)
    this.tidy()
    return head
  }

  /** Drops old versions and cut-off downloads. The pinned commits stay. */
  tidy(all = false) {
    try {
      const folder = join(this.dir, 'objects/pack')
      for (const name of readdirSync(folder)) if (name.startsWith('tmp_')) rmSync(join(folder, name), { force: true })
      this.git([
        '-c',
        'gc.auto=2000',
        '-c',
        'gc.autoPackLimit=10',
        '-c',
        'gc.autoDetach=false',
        'gc',
        ...(all ? [] : ['--auto']),
        '--quiet',
        '--prune=now'
      ])
    } catch {
      // Only disk space is at stake.
    }
  }

  pin(name: 'current' | 'previous' | 'pending' | 'fetched', commit?: string) {
    const ref = 'refs/agent-ops/' + name
    if (commit && !/^[a-f0-9]{40}$/.test(commit)) throw fail('local revision')
    this.git(['update-ref', ...(commit ? [ref, commit] : ['-d', ref])])
  }
  /** `head` itself, or a commit on top of it with the published setup back in place. Other files stay. */
  restore(head: string, published: string) {
    const own = (row: string) => /\t(?:setup|setup\.json|setup\.json\.sig)$/.test(row)
    const rows = (commit: string) => this.git(['ls-tree', '-z', commit]).split('\0').filter(Boolean)
    const now = rows(head)
    const wanted = rows(published).filter(own)
    if (now.filter(own).join() === wanted.join()) return head
    const tree = this.git(['mktree', '-z'], [...now.filter((row) => !own(row)), ...wanted].join('\0') + '\0').trim()
    return this.git(['commit-tree', tree, '-p', head, '-m', 'Restore setup']).trim()
  }
  has(head: string, name: string) {
    return !!this.git(['ls-tree', '-z', head, '--', name])
  }

  async batch(head: string, names: string[], consume: (name: string, bytes: Buffer) => void, limit = fileLimit) {
    if (!names.length) return
    if (names.some((n) => /[\r\n\0]/.test(n))) throw fail('blob name')
    const refs = names.map((n) => head + ':' + n + '\n').join('')
    const headers = this.git(['cat-file', '--batch-check'], refs).trimEnd().split('\n')
    let total = 0
    const ids = headers.map((line, i) => {
      const match = /^([a-f0-9]+) blob (\d+)$/.exec(line)
      if (!match) throw fail('read missing blob')
      const size = Number(match[2])
      total += size
      if (names[i] === 'setup.json' && size > manifestLimit) throw fail('setup.json exceeds 5 MB')
      if (size > limit || total > totalLimit) throw fail('blob size limit')
      return match[1]
    })
    if (ids.length !== names.length) throw fail('blob count')
    const proc = Bun.spawn([...this.args, 'cat-file', '--batch'], {
      cwd: this.dir,
      env: this.env,
      stdin: Buffer.from(ids.join('\n') + '\n'),
      stdout: 'pipe',
      stderr: 'ignore'
    })
    const reader = proc.stdout.getReader()
    let chunk: Uint8Array = new Uint8Array()
    async function take(size: number) {
      const result = Buffer.allocUnsafe(size)
      for (let offset = 0; offset < size;) {
        if (!chunk.length) {
          const { value, done } = await reader.read()
          if (done) throw fail('short blob')
          chunk = value
        }
        const n = Math.min(size - offset, chunk.length)
        result.set(chunk.subarray(0, n), offset)
        chunk = chunk.subarray(n)
        offset += n
      }
      return result
    }
    try {
      for (const [i, line] of headers.entries()) {
        if ((await take(line.length + 1)).toString() !== line + '\n') throw fail('blob header')
        const data = await take(Number(line.split(' ')[2]))
        if ((await take(1))[0] !== 10) throw fail('blob length')
        consume(names[i], data)
      }
      if ((await proc.exited) !== 0) throw fail('cat-file')
    } finally {
      proc.kill()
    }
  }

  async blobs(head: string, names: string[], limit = fileLimit): Promise<Buffer[]> {
    const data: Buffer[] = []
    await this.batch(head, names, (_, bytes) => data.push(bytes), limit)
    return data
  }

  commit(parent: string | undefined, entries: Entry[]): string {
    try {
      rmSync(join(this.dir, 'index.lock'), { force: true })
      this.git(['read-tree', parent ?? '--empty'])
      const old = new Map<string, string>()
      const lines: string[] = []
      for (const row of this.git(['ls-files', '-sz', '--', 'setup', 'setup.json', 'setup.json.sig']).split('\0')) {
        if (!row) continue
        const name = row.slice(row.indexOf('\t') + 1)
        old.set(name, row.split(' ')[1])
        lines.push('0 ' + '0'.repeat(40) + '\t' + name + '\0')
      }
      const paths = entries.flatMap((e) => (e.path ? [e.path] : []))
      if (paths.some((p) => !isAbsolute(p) || /[\r\n]/.test(p))) throw fail('snapshot path')
      const hashes = paths.length
        ? this.git(['hash-object', '-w', '--no-filters', '--stdin-paths'], paths.join('\n') + '\n')
            .trim()
            .split('\n')
        : []
      let i = 0
      for (const entry of entries) {
        const oid = entry.path ? hashes[i++] : old.get(entry.name)
        if (!oid || /[\0\r\n]/.test(entry.name)) throw fail('missing setup file')
        lines.push('100' + (entry.mode ?? 0o644).toString(8) + ' ' + oid + '\t' + entry.name + '\0')
      }
      this.git(['update-index', '-z', '--index-info'], lines.join(''))
      const tree = this.git(['write-tree']).trim()
      return this.git(['commit-tree', tree, ...(parent ? ['-p', parent] : []), '-m', 'Sync setup']).trim()
    } catch (e) {
      if (e instanceof SyncError) throw e
      throw fail('commit')
    }
  }
  push(commit: string) {
    if (!/^[a-f0-9]{40}$/.test(commit)) throw fail('push revision')
    this.git(['push', '--no-follow-tags', '--', this.url, commit + ':' + branch])
  }
}
