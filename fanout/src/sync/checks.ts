import { readFileSync } from 'node:fs'
import { basename, dirname, join, normalize } from 'node:path'
import { settingsId } from './settings'
import { SyncError, type Manifest } from './types'

export interface Finding {
  rule: string
  file: string
}

export function loginFile(path: string) {
  const name = basename(path).toLowerCase()
  if (/^\.env(?:\.|$)/.test(name)) return !/\.(example|sample|template)$/.test(name)
  return (
    /\.(pem|key)$/.test(name) ||
    /^id_(rsa|dsa|ecdsa|ed25519|ed448|xmss)(?:_sk)?$/.test(name) ||
    ['auth.json', '.credentials.json', 'credentials.json', 'settings.local.json', '.netrc', '.npmrc'].includes(name)
  )
}

const known = [
  /\bsk-[\w-]{20,}/g,
  /\b(?:github_pat_|gh[oprsu]_|glpat-|npm_|hf_)[\w-]{20,}/g,
  /\bxox[abeprs]-[\w-]{16,}/g,
  /\bAIza[\w-]{30,}/g,
  /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g,
  /\bSG\.[\w-]{22}\.[\w-]{43}/g,
  /\b[\w-]{23,28}\.[\w-]{6}\.[\w-]{27,}/g,
  /\bya29\.[\w.-]{16,}/g,
  /\beyJ[\w-]{15,}\.eyJ[\w-]{15,}\.[\w-]{20,}/g
]
const assigned =
  /(?:\bBearer\s+|(?:api[_-]?key|token|secret(?:(?:_access)?_key)?|password)["']?\s*[=:]\s*["']?)([\w+/-]{8,}=*)(?![\w(.[+/-])/gi
// PostHog's phc_ keys are public.
const placeholder = /^phc_|example|your|placeholder|dummy|sample|test|fake|x{4,}|\.{3}/i
const example = /1234|abcd/i

/** A value that looks made by a machine, not a word, a name or a placeholder. */
function random(value: string) {
  if (!/\d/.test(value) || !/[a-z]/i.test(value) || placeholder.test(value) || example.test(value)) return false
  const counts = new Map<string, number>()
  for (const c of value) counts.set(c, (counts.get(c) ?? 0) + 1)
  let bits = 0
  for (const n of counts.values()) bits -= (n / value.length) * Math.log2(n / value.length)
  return bits >= 3.3
}

/** `own` is for the user's own documents, where a short password also counts. */
export function hasSecret(text: string, own = false) {
  if (
    /-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----(?:\s|\\n)+(?:[\w-]+:[^\r\n]*\r?\n\s*)*[A-Za-z0-9+/=]{40,}/.test(
      text
    )
  )
    return true
  if (
    known.some((pattern) =>
      [...text.matchAll(pattern)].some(([value]) =>
        /^(?:gh|glpat|sk-|xox|AKIA|ASIA|AIza|SG\.|ya29|eyJ)/.test(value) ? !placeholder.test(value) : random(value)
      )
    )
  )
    return true
  return [...text.matchAll(assigned)].some(([, value]) =>
    own
      ? /\d/.test(value) && /[a-z]/i.test(value) && !placeholder.test(value)
      : value.length >= 16 && !value.startsWith('eyJ') && random(value)
  )
}

export function settingsSecret(text: string) {
  const instructions = JSON.parse(text).codex?.developer_instructions
  return hasSecret(text, true) || (instructions && hasSecret(instructions, true))
}

function* links(text: string) {
  const lines: string[] = []
  let fence: RegExp | undefined
  for (const line of text.replaceAll('\t', '    ').split(/\r?\n/)) {
    if (fence) {
      if (fence.test(line)) fence = undefined
      continue
    }
    const match = /^( *)(\x60{3,}|~{3,})(.*)$/.exec(line)
    if (match && (match[2][0] === '~' || !match[3].includes('\x60'))) {
      fence = new RegExp('^ {0,' + (match[1].length + 3) + '}' + match[2][0] + '{' + match[2].length + ',}\\s*$')
    } else lines.push(line)
  }
  for (const paragraph of lines.join('\n').split(/\n[ \t]*\n/)) {
    const plain = paragraph.replace(/(?<!\x60)(\x60+)(?!\x60).*?(?<!\x60)\1(?!\x60)/gs, '')
    for (const pattern of [
      /\]\(\s*(?:<([^>\n]+)>|([^\s)<>]+))/g,
      /^ {0,3}\[(?!\^)[^\]\n]+\]:[ \t]*(?:<([^>\n]+)>|([^\s)<>]+))(?:[ \t]+(?:"[^"\n]*"|'[^'\n]*'))?[ \t]*$/gm
    ]) {
      for (const m of plain.matchAll(pattern)) yield m[1] ?? m[2]
    }
  }
}

function broken(text: string, file: string, known: Set<string>) {
  for (const link of links(text)) {
    const path = link.split(/[?#]/)[0]
    if (!path || /^(?:[a-z][\w+.-]*:|\/)/i.test(path)) continue
    let target: string
    try {
      target = decodeURIComponent(path)
    } catch {
      return true
    }
    const dest = /^(?:@HOME@|~)\//.test(target)
      ? normalize(target.slice(target.indexOf('/') + 1))
      : join(dirname(file), target)
    if (/^\.(agents|claude)\/bin\//.test(dest) || dest.startsWith('../')) continue
    if (!known.has(dest.replace(/\/$/, ''))) return true
  }
  return false
}

export function checks(
  folder: string,
  items: Manifest['items'],
  changed: string[],
  gitleaks = !!Bun.which('gitleaks')
): Record<string, Finding> {
  const findings: Record<string, Finding> = {}
  const paths = new Set<string>()
  const owners = new Map<string, string>()
  for (const [id, item] of Object.entries(items)) {
    let target = item
    while (target.kind === 'link') target = items[target.to]
    for (const name of Object.keys(target.files)) {
      let file = join(id, name)
      if (item.kind !== 'link') owners.set(file, id)
      while (file !== '.' && !paths.has(file)) {
        paths.add(file)
        file = dirname(file)
      }
    }
  }
  const selected = new Set(changed)
  for (const [file, id] of owners) {
    if (!selected.has(id)) continue
    const text = readFileSync(join(folder, file), 'utf8')
    if (id === settingsId ? settingsSecret(text) : hasSecret(text, items[id].kind === 'file')) {
      findings[id] = { rule: 'possible secret', file }
      // Skills come from other people. A dead link there is not the user's to fix.
    } else if (!findings[id] && items[id].kind === 'file' && file.endsWith('.md') && broken(text, file, paths)) {
      findings[id] = { rule: 'broken link', file }
    }
  }
  if (gitleaks && changed.length) {
    try {
      const result = Bun.spawnSync(
        [
          'gitleaks',
          'dir',
          '--redact',
          '--ignore-gitleaks-allow',
          '--exit-code',
          '42',
          '--report-format',
          'json',
          '--report-path',
          '-',
          '.'
        ],
        { cwd: folder, env: { PATH: process.env.PATH }, stderr: 'ignore', timeout: 120000 }
      )
      if (result.success) return findings
      if (result.exitCode === 42) {
        const reports = JSON.parse(result.stdout.toString())
        if (!reports.length) throw new Error()
        for (const report of reports) {
          const file = normalize(report.File)
          const id = owners.get(file)
          if (!id || !selected.has(id)) throw new Error()
          findings[id] = { rule: 'possible secret', file }
        }
        return findings
      }
    } catch {}
    throw new SyncError('Gitleaks scan failed. Check gitleaks version and run agent-ops sync now.')
  }
  return findings
}
