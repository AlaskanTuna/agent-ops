import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { nowMs } from '../clock'
import { writeDurable } from '../durable'
import { homeDir } from '../paths'
import { selfArgv } from '../self'
import { locked, readState, stateDir } from './state'

const unit = 'agent-ops-sync.timer'
const stamp = () => join(stateDir(), 'schedule')
function systemctl(...args: string[]) {
  try {
    return Bun.spawnSync(['systemctl', '--user', ...args], { stdio: ['ignore', 'ignore', 'ignore'], timeout: 10000 })
      .success
  } catch {
    return false
  }
}

export function timer(on: boolean) {
  const dir = join(process.env.XDG_CONFIG_HOME || join(homeDir(), '.config'), 'systemd/user')
  if (!on) {
    if (existsSync(join(dir, unit))) systemctl('disable', '--now', unit)
    rmSync(stamp(), { force: true })
    return 'off'
  }
  if (systemctl('show-environment')) {
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    const scanner = Bun.which('gitleaks')
    const path =
      '%h/.local/bin:/usr/local/bin:/usr/bin:/bin' + (scanner ? ':' + dirname(scanner).replaceAll('%', '%%') : '')
    writeDurable(
      join(dir, 'agent-ops-sync.service'),
      `[Unit]
Description=Sync the agent-ops setup

[Service]
Type=oneshot
Environment=${JSON.stringify('PATH=' + path)}
Nice=10
TimeoutStartSec=900
ExecStart=%h/.local/lib/agent-ops/app/active/fanout sync --auto
`
    )
    writeDurable(
      join(dir, unit),
      `[Unit]
Description=Sync the agent-ops setup every 30 minutes

[Timer]
OnCalendar=*-*-* *:00,30:00
Persistent=true

[Install]
WantedBy=timers.target
`
    )
    if (systemctl('daemon-reload') && systemctl('enable', '--now', unit)) {
      writeDurable(stamp(), 'systemd')
      return 'every 30 minutes'
    }
  }
  writeDurable(stamp(), String(nowMs()))
  return 'once an hour when you use fanout'
}

export async function maybeLazySync() {
  if (process.env.FANOUT_DEPTH || process.env.FANOUT_NO_LAZY === '1') return
  try {
    const now = nowMs()
    function due() {
      const last = readFileSync(stamp(), 'utf8')
      return last !== 'systemd' && (now < Number(last) || now - Number(last) >= 3600000)
    }
    if (!existsSync(stamp()) || !due()) return
    const start = await locked(() => {
      const setup = readState('setup')
      if (!setup || setup.paused || !due()) return false
      writeDurable(stamp(), String(now))
      return true
    })
    if (!start) return
    const [exe, ...args] = selfArgv(['sync', '--auto'])
    spawn(exe, args, { detached: true, stdio: 'ignore' }).unref()
  } catch {
    // A background check must never break the command.
  }
}
