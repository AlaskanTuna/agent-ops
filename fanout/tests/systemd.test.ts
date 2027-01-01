import { test, expect } from 'bun:test'
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const ROOT = resolve(import.meta.dir, '../..')
const SERVICE = join(ROOT, 'fanout/systemd/fanout-upkeep.service')
const TIMER = join(ROOT, 'fanout/systemd/fanout-upkeep.timer')

function tmpHome(): string {
  const home = mkdtempSync(join(tmpdir(), 'fanout-sys-'))
  if (home === '' || !resolve(home).startsWith(resolve(tmpdir()))) throw new Error('bad tmp home')
  return home
}

test('the unit files verify', () => {
  if (!Bun.which('systemd-analyze')) {
    console.log('SKIP: systemd-analyze absent')
    return
  }
  // %h expands to $HOME, so verify against a temp home holding a dummy
  // executable at the stable active path. The real unit files are checked.
  const home = tmpHome()
  const target = join(home, '.local/lib/agent-ops/app/active/fanout')
  Bun.spawnSync(['mkdir', '-p', join(home, '.local/lib/agent-ops/app/active')])
  writeFileSync(target, '#!/bin/sh\nexit 0\n')
  chmodSync(target, 0o755)
  const p = Bun.spawnSync(['systemd-analyze', '--user', 'verify', SERVICE, TIMER], {
    env: { ...process.env, HOME: home, XDG_RUNTIME_DIR: home } as Record<string, string>,
    stdout: 'pipe',
    stderr: 'pipe'
  })
  expect(p.exitCode, p.stderr.toString()).toBe(0)
}, 60000)

test('the service uses the stable path', () => {
  const service = readFileSync(SERVICE, 'utf8')
  const timer = readFileSync(TIMER, 'utf8')
  expect(service).toContain('ExecStart=%h/.local/lib/agent-ops/app/active/fanout upkeep')
  expect(service).toContain('Type=oneshot')
  expect(timer).toContain('OnCalendar=daily')
  expect(timer).toContain('Persistent=true')
  expect(timer).toContain('RandomizedDelaySec=1h')
})
