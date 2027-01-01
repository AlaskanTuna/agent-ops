import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { type Account, type Agent, AccountError, codexLogin, readRecord, workerFolder } from '../accounts'
import { homeDir } from '../paths'
import { cliEnv } from '../usage'
import { killGroup } from '../exec'

export const names = { codex: 'Codex', claude: 'Claude Code', agy: 'Antigravity', opencode: 'OpenCode' }
export type Tool = keyof typeof names
export type Login = Account & { name: string; agent: Tool }
export const safe = (a: Login) => a.agent !== 'claude' && a.agent !== 'agy'

export function mainHome(agent: 'codex' | 'claude') {
  const key = agent === 'codex' ? 'CODEX_HOME' : 'CLAUDE_CONFIG_DIR'
  const value = process.env[key]
  if (!value) return join(homeDir(), '.' + agent)
  const path = resolve(value.replace(/^~\//, homeDir() + '/'))
  const error = new AccountError(`${key} outside your home folder is not supported. ${names[agent]} was skipped.`)
  if (!path.startsWith(resolve(homeDir()) + '/') || /[\x00-\x1f\x7f]/.test(path)) throw error
  const root = realpathSync(homeDir())
  for (let p = path; p !== resolve(homeDir()); p = dirname(p)) {
    if (lstatSync(p, { throwIfNoEntry: false }) && !realpathSync(p).startsWith(root + '/')) throw error
  }
  return path
}

function json(file: string) {
  try {
    if (!statSync(file).isFile()) return
    return JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    return undefined
  }
}

// Keep the result private. Even a status command may include part of a key.
async function status(agent: 'codex' | 'claude', home: string) {
  const codex = agent === 'codex'
  // Claude writes files into a folder that it has never used, even for a status check.
  if (!codex && !existsSync(join(home, '.credentials.json'))) return
  const env = cliEnv()
  if (codex) env.CODEX_HOME = home
  else if (home !== join(homeDir(), '.claude')) env.CLAUDE_CONFIG_DIR = home
  try {
    const proc = Bun.spawn([agent, ...(codex ? ['login', 'status'] : ['auth', 'status', '--json'])], {
      env,
      stdin: 'ignore',
      stdout: 'pipe',
      stderr: 'pipe',
      detached: true
    })
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      killGroup(proc.pid, 'SIGKILL')
    }, 8000)
    try {
      const [code, out, err] = await Promise.all([
        proc.exited,
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text()
      ])
      if (timedOut) return names[agent] + ' did not answer in 8 seconds. Run fanout setup again to retry.'
      if (code !== 0 || (codex && /not (?:logged|signed) in/i.test(out + err))) return
      if (!codex) {
        const info = JSON.parse(out)
        if (info?.loggedIn !== true) return
        return {
          identity:
            info.email ??
            info.accountId ??
            info.accountUuid ??
            info.account?.email ??
            json(join(home, '.credentials.json'))?.claudeAiOauth?.refreshToken
        }
      }
      const auth = json(join(home, 'auth.json'))
      const login = codexLogin({ agent, home }, false)
      if (login === 'damaged') return
      if (login === 'unknown')
        return 'Fanout cannot see what kind of login Codex uses. Set cli_auth_credentials_store = "file" in the Codex config and run codex login again.'
      if (login === 'apikey' || /api[ _-]?key/i.test(out + err))
        return `Codex API key needs prices in ~/.config/agent-ops/catalog.csv first. Then run fanout account add codex --paid${
          home === join(homeDir(), '.codex') ? '' : ` --id NAME --home '${home}'`
        }`
      return {
        identity:
          auth?.tokens?.account_id ??
          auth?.account_id ??
          auth?.tokens?.id_token ??
          auth?.tokens?.refresh_token ??
          auth?.tokens?.access_token
      }
    } finally {
      clearTimeout(timer)
    }
  } catch {
    return undefined
  }
}

/** The recorded name when it is the same login, or the next free one. */
export function freeId(agent: Agent, base: string, token?: string) {
  const record = readRecord()
  for (let n = 1; ; n++) {
    const id = n === 1 ? base : base + '-' + n
    const old = record.get(id)
    if (!old || (old.agent === agent && !old.home && old.token === token)) return id
  }
}

function openCodeLogin() {
  const auth = json(join(process.env.XDG_DATA_HOME || join(homeDir(), '.local/share'), 'opencode/auth.json'))
  return (
    auth &&
    !Array.isArray(auth) &&
    Object.values(auth).some((entry: any) =>
      [entry?.key, entry?.access, entry?.refresh, entry?.token].some((v) => typeof v === 'string' && v.trim())
    )
  )
}

export async function detect() {
  const logins: Login[] = []
  const messages: string[] = []
  const tools = (Object.keys(names) as Tool[]).filter((t) => {
    if (!Bun.which(t)) return false
    try {
      if (t === 'codex' || t === 'claude') mainHome(t)
      return true
    } catch (err) {
      messages.push((err as Error).message)
      return false
    }
  })
  const dirs = readdirSync(homeDir(), { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => d.name)
    .sort()
  const workers = new Set(['.codex-fanout', '.claude-fanout', workerFolder({ agent: 'claude', id: 'claude' })])
  const probes = tools.flatMap((agent) => {
    if (agent !== 'codex' && agent !== 'claude') return []
    const extras = dirs.filter((d) => d.startsWith('.' + agent + '-') && !workers.has(d) && !/[\x00-\x1f\x7f]/.test(d))
    const main = mainHome(agent).slice(homeDir().length + 1)
    return [main, ...extras.filter((folder) => folder !== main)].map(async (folder) => ({
      main: folder === main,
      agent,
      folder,
      result: await status(agent, join(homeDir(), folder))
    }))
  })
  const record = readRecord()
  const skipped = new Set<Tool>()
  const seen = new Set<string>()
  for (const { agent, folder, main, result } of await Promise.all(probes)) {
    if (!result) continue
    if (typeof result === 'string') {
      skipped.add(agent)
      if (!messages.includes(result)) messages.push(result)
      continue
    }
    if (result.identity) {
      const key = agent + ':' + result.identity
      if (seen.has(key)) continue
      seen.add(key)
    }
    const base = main
      ? agent
      : folder
          .slice(1)
          .toLowerCase()
          .replace(/[^a-z0-9-]/g, '-')
          .slice(0, 32)
    const path = join(homeDir(), folder)
    const canonical = existsSync(path) ? '~' + realpathSync(path).slice(realpathSync(homeDir()).length) : '~/' + folder
    const known = [...record].find(([, a]) => a.agent === agent && a.home === canonical)
    let id = known?.[0] ?? base
    for (let n = 2; !known && (record.has(id) || logins.some((a) => a.id === id)); n++) id = base.slice(0, 26) + '-' + n
    logins.push({
      agent,
      id,
      home: '~/' + folder,
      name:
        names[agent] +
        (main ? '' : folder === '.' + agent + '-2' ? ' (second account)' : ' (' + folder.slice(agent.length + 2) + ')'),
      ...(agent === 'claude'
        ? { reserve: true, token: known?.[1].token ?? id.toUpperCase().replaceAll('-', '_') + '_OAUTH_TOKEN' }
        : {})
    })
  }
  if (tools.includes('agy')) {
    logins.push({ agent: 'agy', id: freeId('agy', 'agy'), name: names.agy })
    messages.push('Antigravity is installed. The test job can check its sign-in.')
  }
  if (tools.includes('opencode') && openCodeLogin())
    logins.push({ id: freeId('opencode', 'opencode'), agent: 'opencode', name: names.opencode })
  const signIn = { codex: 'codex login', claude: 'claude auth login', opencode: 'opencode auth login', agy: 'agy' }
  for (const t of tools)
    if (!skipped.has(t) && !logins.some((a) => a.agent === t))
      messages.push(`${names[t]} is installed but not signed in. Run ${signIn[t]}, then fanout setup to add it.`)
  return { tools, logins, messages }
}
