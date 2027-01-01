import * as p from '@clack/prompts'
import { Transform } from 'node:stream'
import { styleText } from 'node:util'
import banner from './banner.txt' with { type: 'text' }
import { loginHint, accountHome, type Account } from '../accounts'
import { names, safe, type Login, type Tool } from './detect'
import { summary, type Plan } from './plan'
import { testJob } from './job'

const cols = process.stdout.columns || 80
const dim = (s: string) => styleText('dim', s)
const ok = (s: string) => styleText('green', s)
export function wrap(text: string, width = cols - 6) {
  return text
    .split('\n')
    .map((line) => {
      const lines = []
      while (Bun.stringWidth(line) > Math.max(width, 10)) {
        let i = 0
        while (i < line.length && Bun.stringWidth(line.slice(0, i + 1)) <= Math.max(width, 10)) i++
        const space = line.lastIndexOf(' ', i)
        if (space > 0) i = space
        lines.push(line.slice(0, i))
        line = line.slice(i).trimStart()
      }
      return [...lines, line].join('\n')
    })
    .join('\n')
}

export function start() {
  console.log()
  if (cols >= 74)
    banner
      .trimEnd()
      .split('\n')
      .forEach((line, i) => console.log(styleText(i < 2 ? 'white' : i < 4 ? 'gray' : 'dim', line)))
  else console.log(styleText('bold', 'agent-ops'))
  console.log(dim(wrap('\nAll your coding agents. Every machine. One setup.\n')))
}
export function intro() {
  start()
  p.intro(styleText('inverse', ' agent-ops setup '))
}
export function done() {
  const quote = '"fan this out: add tests for each file in src/"'
  p.outro(ok('Done.') + ' Now ask your agent:' + (cols < 77 ? '\n   ' : ' ') + styleText('cyan', wrap(quote)))
}
export function cancel(wrote = false, code = 1): never {
  p.cancel(wrote ? 'Stopped. Run agent-ops setup to continue.' : 'Stopped. Nothing was changed.')
  process.exit(code)
}
export async function ask<T>(q: Promise<T | symbol>, wrote = false) {
  const answer = await q
  if (p.isCancel(answer)) cancel(wrote)
  return answer as Exclude<T, symbol>
}

function warnOverride(key: string, claude: boolean) {
  if (process.env[key]) p.log.warn(wrap(key + ' wins over the saved ' + (claude ? 'token' : 'key') + '.'))
}

export async function hidden(key: string, claude: boolean, home?: string, wrote = false) {
  warnOverride(key, claude)
  if (claude) {
    const cmd = loginHint('CLAUDE_CONFIG_DIR', home, 'claude setup-token')
    p.log.info(
      wrap(
        'Claude Code needs its own sign-in to run jobs. Run ' +
          cmd +
          ' in another terminal. The token stays on this machine.'
      )
    )
  }
  // Readline treats each pasted newline as Enter. Keep only the final submit.
  const input = claude
    ? new Transform({
        transform(chunk, _, done) {
          done(null, chunk.toString().replace(/[ \t\n]|\r(?!$)/g, ''))
        }
      })
    : undefined
  if (input) process.stdin.setRawMode(true).pipe(input)
  return ask(
    p
      .password({
        input,
        message: claude ? 'Paste the token' : 'Paste the API key',
        clearOnError: true,
        validate: (v) => {
          if (claude)
            return /^sk-ant-oat01-[\w-]{90,}$/.test(v ?? '')
              ? undefined
              : 'Paste the full token. It may have been cut at a line break.'
          if (!v || !/^[\w.+=\/-]{8,}$/.test(v)) return 'Paste the API key again'
        }
      })
      .finally(() => {
        if (input) {
          process.stdin.unpipe(input)
          process.stdin.setRawMode(false).pause()
        }
      }),
    wrote
  )
}

export async function choose(logins: Login[], adding = false, saved?: Plan) {
  const defaults = logins.filter(safe)
  let picked = logins
  if (!adding && defaults.length === 1 && logins.length === 1) {
    const name = defaults[0].name
    p.log.success(
      wrap(name + ' will do the work') +
        '\n' +
        dim(wrap('Add another agent later and work can switch when ' + name + ' hits its limit'))
    )
  } else {
    const ids = await ask(
      p.multiselect({
        message: 'Which accounts can take work?',
        required: true,
        options: logins.map((a) => ({
          value: a.id,
          label: a.name,
          hint: a.reserve
            ? 'shares the limit of your own sessions'
            : a.agent === 'agy'
              ? 'test to check sign-in'
              : 'signed in' + (a.home ? ' · ' + a.home : '')
        })),
        initialValues: defaults.map((a) => a.id)
      })
    )
    picked = logins.filter((a) => ids.includes(a.id))
  }
  const values: Record<string, string> = {}
  for (const a of picked) {
    const { token, home } = a
    if (!token || !home) continue
    if (saved?.edits.some((args) => args.includes(token) && args.includes(home))) warnOverride(token, true)
    else values[token] = await hidden(token, true, home === '~/.claude' ? undefined : accountHome(a))
  }
  return { picked, values }
}
export async function leaders(tools: Tool[]) {
  if (tools.length === 1 && tools[0] !== 'claude') return tools
  const ordered = [...tools].sort((a, b) => Number(b === 'claude') - Number(a === 'claude'))
  return ask(
    p.multiselect({
      message: 'Which agents should be able to hand out work?',
      required: false,
      initialValues: ordered,
      options: ordered.map((t) => ({
        value: t,
        label: names[t],
        hint: t === 'claude' ? 'adds 1 skill and 2 hooks' : 'adds 1 skill'
      }))
    })
  )
}

export function show(plan: Plan) {
  const s = summary(plan)
  for (const f of s.files) if (f.conflict) p.log.warn(wrap(f.path + ' · ' + f.conflict))
  const lines = [
    ['Accounts', s.accounts.join(', ') || 'none'],
    ['Agents', s.agents.map((t) => names[t]).join(', ') || 'none'],
    ...s.files.map((f) =>
      f.action.startsWith('Link to ') ? ['Link', f.path + ' → ' + f.action.slice(8)] : [f.action, f.path]
    ),
    ['Checks', 'once a day when you use agent-ops'],
    ['Paid APIs', s.paid.join(', ') || 'none']
  ]
  p.note(lines.map(([k, v]) => wrap(k.padEnd(12) + v, cols - 10)).join('\n'), 'Ready to set up')
}

export async function firstJob(list: Account[]) {
  const label = list.length === 1 && !list[0].paid ? (list[0].name ?? list[0].id) : 'account'
  if (
    !(await ask(
      p.confirm({ message: wrap('Run a small test job? It uses a little of your ' + label + ' limit.') }),
      true
    ))
  )
    return
  // Clack's animated spinner exits immediately on Ctrl+C, bypassing job cleanup.
  const controller = new AbortController()
  const stop = () => controller.abort()
  process.on('SIGINT', stop)
  process.on('SIGTERM', stop)
  try {
    const result = await testJob((msg) => p.log.info(wrap(msg)), controller.signal)
    if (result.lines) {
      p.log.success('Your first job worked')
      p.log.message(wrap(result.lines.join('\n')))
    } else p.log.error(wrap(result.error))
  } catch {
    if (controller.signal.aborted) cancel(true)
    p.log.error(wrap('The test job could not start. Run agent-ops doctor, then agent-ops setup.'))
  } finally {
    process.off('SIGINT', stop)
    process.off('SIGTERM', stop)
  }
}
