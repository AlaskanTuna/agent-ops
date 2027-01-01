import { onTestFinished, expect } from 'bun:test'
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  lstatSync,
  readlinkSync,
  rmSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

export const data = '.local/share/agent-ops/fanout/'
export const config = '.config/agent-ops/config.toml'
export const settings = '.claude/settings.json'
export const secret = 'never-print-this'
export const token = 'sk-ant-oat01-' + 'testonly'.repeat(12)
export const codex = `case "$1" in
  login) [ "$2" = status ] && [ -n "$CODEX_HOME" ] && echo 'Logged in using ChatGPT' >&2 ;;
  exec) echo done > summary.txt ;;
  *) exit 1 ;;
esac`
export const claude = `[ "$1 $2" = "auth status" ] && [ -z "$CLAUDE_CONFIG_DIR" ] || exit 1
echo '{"loggedIn":true,"email":"one@example.invalid"}'`

export function machine(installed = true) {
  const box = mkdtempSync(join(tmpdir(), 'setup-'))
  onTestFinished(() => rmSync(box, { recursive: true, force: true }))
  const home = join(box, 'home')
  const path = (name: string) => join(home, name)
  const file = (name: string, text: string, mode = 0o600) => {
    mkdirSync(dirname(path(name)), { recursive: true })
    writeFileSync(path(name), text, { mode })
  }
  const bin = (name: string, body: string) => {
    file('bin/' + name, '#!/bin/sh\n' + body + '\n', 0o700)
    // Setup asks Claude only about folders that already hold a login.
    if (name === 'claude') file('.claude/.credentials.json', '{}')
  }
  const read = (name: string) => readFileSync(path(name), 'utf8')
  const snapshot = () =>
    readdirSync(home, { recursive: true, encoding: 'utf8' })
      .sort()
      .map((name) => {
        const s = lstatSync(path(name))
        return [
          name,
          s.mode,
          s.isSymbolicLink()
            ? readlinkSync(path(name))
            : s.isFile()
              ? new Bun.CryptoHasher('sha256').update(readFileSync(path(name))).digest('hex')
              : ''
        ]
      })
  mkdirSync(path('bin'), { recursive: true })
  if (installed)
    for (const name of ['skill/SKILL.md', 'active/fanout-session-hook', 'active/fanout-stop-hook'])
      file('.local/lib/agent-ops/app/' + name, 'fixture', 0o700)
  const env: Record<string, string> = {
    HOME: home,
    PATH: path('bin'),
    TMPDIR: box,
    TERM: 'xterm-256color',
    LANG: 'C.UTF-8',
    NO_COLOR: '1',
    BUN_RUNTIME_TRANSPILER_CACHE_PATH: '0',
    FANOUT_LAZY_LOG: path('unexpected-upkeep')
  }
  const cli = process.env.SETUP_BINARY
    ? [process.env.SETUP_BINARY]
    : [process.execPath, join(import.meta.dir, '../../src/cli.ts')]
  function run(...args: string[]) {
    const r = Bun.spawnSync([...cli, ...args], { env, cwd: home, stdin: 'ignore', timeout: 12000 })
    const out = r.stdout.toString() + r.stderr.toString()
    expect(out).not.toContain(secret)
    expect(out).not.toContain(token)
    return { code: r.exitCode, out }
  }
  async function tty(answers: [string, string | (() => string)][], cols = 80, killAfter = 0, argv = [...cli, 'setup']) {
    const command = [...argv]
    if (killAfter) {
      // Inject a hard stop between real writes, without a crash flag in the program.
      const preload = join(box, 'interrupt.js')
      writeFileSync(
        preload,
        `import { readFileSync } from 'node:fs'
Bun.plugin({
  name:'interrupt',
  setup(build){
    build.onLoad({filter:/setup\\/apply\\.ts$/}, ({path})=>{
      const stop='; if(--left===0) process.kill(process.pid,"SIGKILL");'
      const contents='let left=${killAfter};'+readFileSync(path,'utf8')
        .replace('writeDurable(pendingPath(), JSON.stringify(p))', '$&'+stop)
        .replace('writes[i]()','$&'+stop)
      return {contents,loader:'ts'}
    })
  }
})`
      )
      command.splice(1, 0, '--preload', preload)
    }
    let raw = '',
      at = 0
    const decoder = new TextDecoder()
    const proc = Bun.spawn(command, {
      env,
      cwd: home,
      terminal: {
        cols,
        rows: 45,
        data(term, bytes) {
          raw += decoder.decode(bytes, { stream: true })
          if (answers.length && Bun.stripANSI(raw.slice(at)).includes(answers[0][0])) {
            const [, answer] = answers.shift()!
            at = raw.length
            setTimeout(() => term.write(typeof answer === 'string' ? answer : answer()), 25)
          }
        }
      }
    })
    const timer = setTimeout(() => proc.kill('SIGKILL'), 4000)
    const code = await proc.exited
    clearTimeout(timer)
    await Bun.sleep(15)
    proc.terminal?.close()
    expect(raw).not.toContain(token)
    expect(raw).not.toContain(secret)
    expect(raw).not.toMatch(/\x1b\[[\d;]+m/)
    const out = Bun.stripANSI(raw)
    expect(answers.length, out).toBe(0)
    return { code, out, raw, signal: proc.signalCode }
  }
  return { home, cli, env, path, file, bin, read, snapshot, run, tty, box }
}
