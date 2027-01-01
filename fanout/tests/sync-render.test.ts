import { expect, test } from 'bun:test'
import { render, unrender } from '../src/sync/render'
import { SyncError } from '../src/sync/types'

const home = '/home/a.b'
const notes = Buffer.from('local @HOME@\n')
const bytes = (s: string) => Buffer.from(s, 'latin1')

test('render matches Python byte replacements and trims only LF before local notes', () => {
  const data = bytes('\xff@HOME@ and @HOME@/docs\r\n\n\n')
  const plain = bytes('\xff/home/a.b and /home/a.b/docs\r\n\n\n')
  for (const id of ['.agents/AGENTS.md', '.claude/CLAUDE.md']) {
    const result = render(id, data, home, notes)
    expect(result).toEqual(bytes('\xff/home/a.b and /home/a.b/docs\r\n\nlocal @HOME@\n'))
    expect(render(id, data, home, Buffer.alloc(0))).toEqual(plain)
    expect(unrender(id, result, home, notes)).toEqual(bytes('\xff@HOME@ and @HOME@/docs\r\n'))
  }
  expect(render('.agents/docs/a.md', data, home, notes)).toEqual(plain)
  for (const id of ['.agents/skills/test', '.config/agent-ops/catalog.shared.csv']) {
    expect(render(id, data, home, notes)).toEqual(data)
    expect(unrender(id, data, home, notes)).toEqual(data)
  }
})

test('source replaces only whole home paths and refuses ambiguous placeholders', () => {
  const id = '.agents/AGENTS.md'
  const text = '/home/a.b-x /home/a.b.old /home/a.bc x/home/a.b /home/axb'
  expect(unrender(id, bytes(text + ' (/home/a.b/x) /home/a.b.'), home, notes)).toEqual(
    bytes(text + ' (@HOME@/x) @HOME@.')
  )
  expect(() => unrender(id, bytes('secret @HOME@'), home, notes)).toThrow(SyncError)
})

test('a docs subfolder called skills still gets the home path', () => {
  const id = '.agents/docs/skills/setup.md'
  expect(render(id, bytes('@HOME@/docs'), home, notes)).toEqual(bytes(home + '/docs'))
  expect(unrender(id, bytes(home + '/docs'), home, notes)).toEqual(bytes('@HOME@/docs'))
})
