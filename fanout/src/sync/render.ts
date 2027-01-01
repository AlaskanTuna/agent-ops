import { itemKind } from './items'
import { SyncError } from './types'

const start = '<!-- agent-ops: notes for this machine -->'
const end = '<!-- agent-ops: end of notes -->'
export const invalidNotes = 'invalid local notes markers'
const instructions = new Set(['.agents/AGENTS.md', '.claude/CLAUDE.md'])

export function render(id: string, data: Buffer, home: string, local: Buffer): Buffer {
  if (!id.endsWith('.md') || itemKind(id) === 'skill') return data
  const path = Buffer.from(home).toString('latin1')
  const text = data.toString('latin1').replaceAll('@HOME@', () => path)
  if (!local.length || !instructions.has(id)) return Buffer.from(text, 'latin1')
  return Buffer.concat([
    Buffer.from(text.replace(/\n+$/, '') + '\n\n' + start + '\n', 'latin1'),
    local,
    Buffer.from((local.at(-1) === 10 ? '' : '\n') + end + '\n')
  ])
}

export function unrender(id: string, data: Buffer, home: string, local: Buffer): Buffer {
  if (!id.endsWith('.md') || itemKind(id) === 'skill') return data
  let text = data.toString('latin1')
  if (instructions.has(id)) {
    const first = text.indexOf(start)
    const last = text.indexOf(end)
    if (first >= 0 || last >= 0) {
      if (first < 0 || last < first || first !== text.lastIndexOf(start) || last !== text.lastIndexOf(end))
        throw new SyncError(invalidNotes)
      const before = text.slice(0, first).replace(/(\r?\n)\r?\n$/, '$1')
      text = before + text.slice(last + end.length).replace(/^\r?\n/, '')
    } else if (local.length && text.endsWith('\n\n' + local.toString('latin1'))) text = text.slice(0, -local.length - 1)
  }
  return portableHome(Buffer.from(text, 'latin1'), home)
}

export function portableHome(data: Buffer, home: string) {
  const text = data.toString('latin1')
  if (text.includes('@HOME@'))
    throw new SyncError('Literal @HOME@ in a document. Remove it and run agent-ops sync now.')
  const path = Buffer.from(home)
    .toString('latin1')
    .replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const whole = new RegExp(`(?<![\\w.-])${path}(?![\\w-]|\\.\\w)`, 'g')
  return Buffer.from(text.replace(whole, '@HOME@'), 'latin1')
}
