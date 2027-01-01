import { spawn } from 'node:child_process'
import { mkdirSync, openSync, readFileSync, writeSync, closeSync } from 'node:fs'
import { dirname } from 'node:path'
import type { Adapter, BuiltCommand } from './adapters/types'

export interface ProcessResult {
  exit: number | null
  stdout: string
  stderr: string
  timedOut: boolean
}

export interface SpawnInfo {
  pid: number
  pgid: number
}

export interface RunProcessOptions {
  cwd: string
  env: Record<string, string>
  timeoutS: number
  logOut: string
  logErr: string
  stdinPath?: string
  stdinText?: string
  /** Keys the worker holds. They are replaced before its output is stored. */
  secrets?: string[]
  onSpawn?: (info: SpawnInfo) => void
}

const STDOUT_TAIL = 256 * 1024
const STDERR_TAIL = 64 * 1024

const ALLOW = [
  // Not a secret: lets session-aware tools (the Claude Code HUD's worker count)
  // attribute a worker to the session that dispatched it.
  'CLAUDE_CODE_SESSION_ID',
  // The off switch for lazy upkeep holds for a fanout command a worker runs.
  'FANOUT_NO_LAZY',
  // HC_TERMINAL_ID, HC_TERMINAL_SOCKET and HC_SCOPE (herdr) are left out on purpose: a worker
  // must not be credited to the user's pane, nor report a status for it over herdr's socket.
  'PATH',
  'HOME',
  'USER',
  'LOGNAME',
  'SHELL',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'TERM',
  'TMPDIR',
  'TZ',
  'XDG_CONFIG_HOME',
  'XDG_DATA_HOME',
  'XDG_CACHE_HOME',
  'XDG_STATE_HOME',
  'SSL_CERT_FILE',
  'SSL_CERT_DIR',
  'NODE_EXTRA_CA_CERTS',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'NO_PROXY',
  'http_proxy',
  'https_proxy',
  'no_proxy'
]

export function readStartTicks(pid: number): number {
  try {
    const text = readFileSync(`/proc/${pid}/stat`, 'utf8')
    const idx = text.lastIndexOf(')')
    if (idx < 0) return 0
    const fields = text
      .slice(idx + 1)
      .trim()
      .split(/\s+/)
    const ticks = Number(fields[19])
    return Number.isFinite(ticks) ? ticks : 0
  } catch {
    return 0
  }
}

export function killGroup(pgid: number, sig: NodeJS.Signals = 'SIGTERM'): void {
  try {
    if (process.platform !== 'win32' && pgid > 0) process.kill(-pgid, sig)
  } catch {
    // already gone
  }
}

export function workerEnv(adapter: Adapter, built: BuiltCommand): Record<string, string> {
  const env: Record<string, string> = {}
  for (const k of ALLOW) {
    const v = process.env[k]
    if (v !== undefined) env[k] = v
  }
  for (const pat of adapter.envAllow ?? []) {
    if (pat.endsWith('*')) {
      const pre = pat.slice(0, -1)
      for (const [k, v] of Object.entries(process.env)) {
        if (k.startsWith(pre) && v !== undefined) env[k] = v
      }
    } else {
      const v = process.env[pat]
      if (v !== undefined) env[pat] = v
    }
  }
  for (const [k, v] of Object.entries(built.env)) {
    if (v === null) delete env[k]
    else env[k] = v
  }
  const depthRaw = Number.parseInt(process.env.FANOUT_DEPTH ?? '0', 10)
  env.FANOUT_DEPTH = String((Number.isFinite(depthRaw) ? depthRaw : 0) + 1)
  return env
}

/** Replace known secrets in a byte stream, also when one is split across two chunks. */
function redactor(secrets: string[]): { push(d: Buffer): Buffer; end(): Buffer } {
  const keys = [...new Set(secrets)].filter((s) => s.length >= 8).map((s) => Buffer.from(s))
  keys.sort((a, b) => b.length - a.length)
  const mark = Buffer.from('[secret]')
  let held = Buffer.alloc(0)
  const clean = (d: Buffer): Buffer => {
    let out = d
    for (const k of keys) {
      const parts: Buffer[] = []
      let from = 0
      for (let at = out.indexOf(k); at >= 0; at = out.indexOf(k, from)) {
        parts.push(out.subarray(from, at), mark)
        from = at + k.length
      }
      if (from > 0) out = Buffer.concat([...parts, out.subarray(from)])
    }
    return out
  }
  return {
    push(d) {
      if (keys.length === 0) return d
      const all = clean(Buffer.concat([held, d]))
      // Hold back only a tail that could be the start of a secret, so live logs stay current.
      let keep = 0
      for (const k of keys) {
        for (let n = Math.min(k.length - 1, all.length); n > keep; n--) {
          if (all.subarray(all.length - n).equals(k.subarray(0, n))) keep = n
        }
      }
      held = Buffer.from(all.subarray(all.length - keep))
      return all.subarray(0, all.length - keep)
    },
    end() {
      const rest = held
      held = Buffer.alloc(0)
      return rest
    }
  }
}

export async function runProcess(argv: string[], o: RunProcessOptions): Promise<ProcessResult> {
  mkdirSync(dirname(o.logOut), { recursive: true, mode: 0o700 })
  mkdirSync(dirname(o.logErr), { recursive: true, mode: 0o700 })
  return new Promise((resolvePromise) => {
    let outFd = -1
    let errFd = -1
    try {
      outFd = openSync(o.logOut, 'w', 0o600)
      errFd = openSync(o.logErr, 'w', 0o600)
    } catch {
      // log failures never break a run
    }
    // The brief reaches the worker on stdin when the adapter asks for it: a file is passed as the fd itself,
    // text is written to a pipe. Otherwise stdin is closed.
    let inFd = -1
    if (o.stdinPath !== undefined) {
      try {
        inFd = openSync(o.stdinPath, 'r')
      } catch {
        inFd = -1
      }
    }
    const stdinMode = inFd >= 0 ? inFd : o.stdinText !== undefined ? 'pipe' : 'ignore'
    const child = spawn(argv[0], argv.slice(1), {
      cwd: o.cwd,
      env: o.env,
      detached: process.platform !== 'win32',
      stdio: [stdinMode, 'pipe', 'pipe']
    })
    if (inFd >= 0) {
      try {
        closeSync(inFd)
      } catch {
        // ignore
      }
    }
    if (o.stdinText !== undefined && child.stdin) {
      child.stdin.on('error', () => {})
      child.stdin.end(o.stdinText)
    }
    let stdout = ''
    let stderr = ''
    let timedOut = false
    let done = false
    const timers: ReturnType<typeof setTimeout>[] = []
    const outSecrets = redactor(o.secrets ?? [])
    const errSecrets = redactor(o.secrets ?? [])
    const finish = (exit: number | null) => {
      if (done) return
      done = true
      onOut(outSecrets.end())
      onErr(errSecrets.end())
      for (const t of timers) clearTimeout(t)
      if (outFd >= 0) {
        try {
          closeSync(outFd)
        } catch {
          // ignore
        }
      }
      if (errFd >= 0) {
        try {
          closeSync(errFd)
        } catch {
          // ignore
        }
      }
      resolvePromise({ exit, stdout, stderr, timedOut })
    }
    const write = (fd: number, d: Buffer) => {
      if (fd < 0) return
      try {
        writeSync(fd, d)
      } catch {
        // ignore
      }
    }
    const outDecoder = new TextDecoder()
    const errDecoder = new TextDecoder()
    const onOut = (d: Buffer) => {
      write(outFd, d)
      stdout = (stdout + outDecoder.decode(d, { stream: true })).slice(-STDOUT_TAIL)
    }
    const onErr = (d: Buffer) => {
      write(errFd, d)
      stderr = (stderr + errDecoder.decode(d, { stream: true })).slice(-STDERR_TAIL)
    }
    child.stdout?.on('data', (d: Buffer) => onOut(outSecrets.push(d)))
    child.stderr?.on('data', (d: Buffer) => onErr(errSecrets.push(d)))
    if (child.pid) {
      try {
        o.onSpawn?.({ pid: child.pid, pgid: child.pid })
      } catch {
        // observer errors never break a run
      }
    }
    const pgid = child.pid ?? 0
    const timer = setTimeout(() => {
      timedOut = true
      killGroup(pgid, 'SIGTERM')
      const sigkill = setTimeout(() => killGroup(pgid, 'SIGKILL'), 5000)
      if (sigkill.unref) sigkill.unref()
      timers.push(sigkill)
    }, o.timeoutS * 1000)
    if (timer.unref) timer.unref()
    timers.push(timer)
    child.on('close', (code) => {
      finish(code)
    })
    child.on('error', () => {
      finish(null)
    })
  })
}
