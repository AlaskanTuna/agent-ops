import { test, expect } from 'bun:test'
import { mkdirSync, mkdtempSync, readdirSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { sandbox } from './helpers/sandbox'

const ROOT = resolve(import.meta.dir, '../..')
const VERIFY_SH = join(ROOT, 'fanout/install/verify.sh')

function sandboxEnv(extra: Record<string, string> = {}): Record<string, string> {
  const sb = sandbox()
  return { ...sb.env, ...extra }
}

function tmpHome(): string {
  const home = mkdtempSync(join(tmpdir(), 'fanout-verify-'))
  if (home === '' || !resolve(home).startsWith(resolve(tmpdir()))) throw new Error('bad tmp home')
  return home
}

test('the sandbox verification passes', () => {
  const r = Bun.spawnSync(['bash', VERIFY_SH], {
    cwd: ROOT,
    env: sandboxEnv(),
    stdout: 'pipe',
    stderr: 'pipe'
  })
  const out = r.stdout.toString()
  expect(r.exitCode).toBe(0)
  for (const name of ['version', 'fallback', 'cost', 'dryrun', 'detach', 'report', 'hygiene']) {
    expect(out, name).toMatch(new RegExp(`^PASS ${name}:`, 'm'))
  }
  expect(out.trim().split('\n').at(-1)).toBe('ALL PASS')
}, 300000)

test('a broken fake worker fails the checks', () => {
  const r = Bun.spawnSync(['bash', VERIFY_SH], {
    cwd: ROOT,
    env: sandboxEnv({ FANOUT_FAKE_WORKER: '/nonexistent' }),
    stdout: 'pipe',
    stderr: 'pipe'
  })
  const out = r.stdout.toString()
  expect(r.exitCode).toBe(1)
  expect(out).toMatch(/^FAIL fallback:/m)
  expect(out).toMatch(/^FAIL cost:/m)
  expect(out.trim().split('\n').at(-1)).toMatch(/^FAILED [1-9]/)
}, 300000)

test('live mode checks both command names and the installed skill', () => {
  const home = tmpHome()
  const app = join(home, '.local/lib/agent-ops/app')
  mkdirSync(join(app, 'active'), { recursive: true })
  writeFileSync(join(app, 'active/fanout'), '', { mode: 0o700 })
  mkdirSync(join(home, '.local/bin'))
  for (const name of ['agent-ops', 'fanout']) symlinkSync(join(app, 'active/fanout'), join(home, '.local/bin', name))
  mkdirSync(join(app, 'skill'))
  for (const dir of ['.agents', '.claude']) {
    mkdirSync(join(home, dir, 'skills'), { recursive: true })
    symlinkSync(join(app, 'skill'), join(home, dir, 'skills/fanout'))
  }
  const r = Bun.spawnSync(['bash', VERIFY_SH, '--live'], {
    env: { ...process.env, HOME: home, PATH: process.env.PATH ?? '' } as Record<string, string>,
    stdout: 'pipe',
    stderr: 'pipe'
  })
  const out = r.stdout.toString()
  expect(r.exitCode).toBe(1)
  expect(out).toMatch(/^PASS bin:/m)
  expect(out).toMatch(/^PASS skill:/m)
  expect(out).toMatch(/^FAIL hooks:/m)
  expect(out).toMatch(/^FAIL catalog:/m)
  expect(out).toMatch(/^FAIL docs:/m)
}, 180000)

test('live mode never writes', () => {
  const home = tmpHome()
  const before = snapshot(home)
  const r = Bun.spawnSync(['bash', VERIFY_SH, '--live'], {
    env: { ...process.env, HOME: home, PATH: process.env.PATH ?? '' } as Record<string, string>,
    stdout: 'pipe',
    stderr: 'pipe'
  })
  expect(r.exitCode).toBe(1)
  expect(snapshot(home)).toBe(before)
}, 180000)

function snapshot(home: string): string {
  const files: string[] = []
  const walk = (dir: string) => {
    for (const e of readdirSync(dir)) {
      const p = join(dir, e)
      let st
      try {
        st = statSync(p)
      } catch {
        files.push(`${p.slice(home.length)}:link`)
        continue
      }
      if (st.isDirectory()) walk(p)
      else files.push(`${p.slice(home.length)}:${st.isFile() ? `${st.size}:${st.mode & 0o777}` : 'other'}`)
    }
  }
  walk(home)
  return files.sort().join('\n')
}
