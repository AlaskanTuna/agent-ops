import { readFileSync } from 'node:fs'
import { basename, dirname, join, normalize } from 'node:path'
import { scrubText } from '../scrub'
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
  const known = new Set<string>()
  const owners = new Map<string, string>()
  for (const [id, item] of Object.entries(items)) {
    let target = item
    while (target.kind === 'link') target = items[target.to]
    for (const name of Object.keys(target.files)) {
      let file = join(id, name)
      if (item.kind !== 'link') owners.set(file, id)
      while (file !== '.' && !known.has(file)) {
        known.add(file)
        file = dirname(file)
      }
    }
  }
  const selected = new Set(changed)
  for (const [file, id] of owners) {
    if (!selected.has(id)) continue
    const text = readFileSync(join(folder, file), 'utf8')
    if (
      scrubText(text, text.length) !== text ||
      /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----|\b(?:github_pat_|gh[orsu]_)[\w-]{16,}|\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/.test(
        text
      )
    ) {
      findings[id] = { rule: 'possible secret', file }
    } else if (!findings[id] && file.endsWith('.md') && broken(text, file, known)) {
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
    throw new SyncError('Gitleaks scan failed. Check gitleaks version and run fanout sync now.')
  }
  return findings
}
