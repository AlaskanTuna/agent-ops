import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { Sandbox } from './sandbox'

export function machine() {
  const sb = new Sandbox(true)
  const dir = join(sb.home, '.config/agent-ops')
  mkdirSync(dir, { recursive: true })
  const file = join(dir, 'config.toml')
  const configure = (s: string) => writeFileSync(file, s, { mode: 0o600 })
  const folder = (name: string) => {
    const path = join(sb.home, name)
    mkdirSync(path, { recursive: true })
    return path
  }
  // Only fixture programs are on PATH. Always use a plain workspace.
  sb.env.PATH = join(sb.home, 'bin')
  symlinkSync(process.execPath, join(sb.env.PATH, 'bun'))
  sb.bin('git', '#!/bin/sh\nexit 1\n')
  sb.env.FANOUT_NOTIFY_CMD = '/bin/true'
  sb.env.FANOUT_OPENROUTER_URL = 'http://127.0.0.1:9'
  sb.env.FANOUT_META_URL = 'http://127.0.0.1:9'
  for (const key of Object.keys(sb.env)) if (/TOKEN|KEY|SECRETS|PROXY_DIR/.test(key)) delete sb.env[key]
  const job = ['--brief', sb.brief(), '--dir', sb.repo, '--kind', 'inventory', '--public']
  const pick = (...args: string[]) => sb.fanout(['pick', '--all', ...job, ...args])
  const run = (model: string, ...args: string[]) =>
    sb.fanout(['run', ...job, '--in-place', '--pin', '--model', model, '--max-attempts', '1', ...args])
  const account = (...args: string[]) => sb.fanout(['account', ...args])
  return { sb, folder, file, configure, job, pick, run, account }
}
