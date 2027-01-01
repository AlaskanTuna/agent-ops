import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { SyncError } from './types'

const namespace = 'agent-ops-setup'

function ssh(args: string[], failure: string, input?: Uint8Array) {
  try {
    const result = Bun.spawnSync(['ssh-keygen', ...args], {
      env: { PATH: '/usr/bin:/bin', SSH_ASKPASS_REQUIRE: 'never' },
      stdin: input ?? 'ignore',
      stderr: 'ignore',
      timeout: 15000
    })
    if (result.success) return result.stdout
  } catch {}
  throw new SyncError(failure)
}

export function publicKey(value: unknown): string {
  if (typeof value === 'string' && /^ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAI[A-Za-z0-9+/]{43}$/.test(value)) return value
  throw new SyncError('Invalid Ed25519 public key. Run fanout sync code on the source.')
}

export function makeKey(path: string): string {
  try {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
    if (!existsSync(path) && !existsSync(path + '.pub')) {
      ssh(['-q', '-t', 'ed25519', '-N', '', '-C', '', '-f', path], 'Cannot create key. Run fanout sync init.')
      return publicKey(readFileSync(path + '.pub', 'utf8').trim())
    }
  } catch {}
  throw new SyncError('Cannot create sync key or key exists. Check fanout sync before running fanout sync init.')
}

export function sign(path: string, bytes: Uint8Array): Buffer {
  return ssh(
    ['-Y', 'sign', '-n', namespace, '-f', path],
    'Cannot sign setup. If the key was lost, run fanout sync init --new-key.',
    bytes
  )
}

export function verify(key: string, bytes: Uint8Array, signature: Uint8Array): void {
  const failure = 'Setup signature verification failed. Check fanout sync on the source.'
  let dir: string | undefined
  try {
    dir = mkdtempSync(join(tmpdir(), 'sync-verify-'))
    const allowed = join(dir, 'allowed')
    writeFileSync(allowed, 'setup ' + publicKey(key) + '\n')
    writeFileSync(allowed + '.sig', signature)
    ssh(['-Y', 'verify', '-n', namespace, '-I', 'setup', '-f', allowed, '-s', allowed + '.sig'], failure, bytes)
  } catch {
    throw new SyncError(failure)
  } finally {
    if (dir) rmSync(dir, { recursive: true, force: true })
  }
}
