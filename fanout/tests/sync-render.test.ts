import { expect, test } from 'bun:test'
import { render, unrender } from '../src/sync/render'
import { SyncError } from '../src/sync/types'

const home = '/srv/a.b'
const notes = Buffer.from('local @HOME@\n')
const bytes = (s: string) => Buffer.from(s, 'latin1')

test('render matches Python byte replacements and trims only LF before local notes', () => {
  const data = bytes('\xff@HOME@ and @HOME@/docs\r\n\n\n')
  const plain = bytes('\xff/srv/a.b and /srv/a.b/docs\r\n\n\n')
  for (const id of ['.agents/AGENTS.md', '.claude/CLAUDE.md']) {
    const result = render(id, data, home, notes)
    const legacy = '\xff/srv/a.b and /srv/a.b/docs\r\n\nlocal @HOME@\n'
    const start = '<!-- agent-ops: notes for this machine -->'
    const end = '<!-- agent-ops: end of notes -->'
    expect(result).toEqual(bytes('\xff/srv/a.b and /srv/a.b/docs\r\n\n' + start + '\nlocal @HOME@\n' + end + '\n'))
    expect(unrender(id, bytes(legacy), home, notes)).toEqual(bytes('\xff@HOME@ and @HOME@/docs\r\n'))
    expect(unrender(id, bytes(result.toString('latin1') + 'more'), home, bytes('changed'))).toEqual(
      bytes('\xff@HOME@ and @HOME@/docs\r\nmore')
    )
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
  const text = '/srv/a.b-x /srv/a.b.old /srv/a.bc x/srv/a.b /srv/axb'
  expect(unrender(id, bytes(text + ' (/srv/a.b/x) /srv/a.b.'), home, notes)).toEqual(
    bytes(text + ' (@HOME@/x) @HOME@.')
  )
  expect(() => unrender(id, bytes('secret @HOME@'), home, notes)).toThrow(SyncError)
})

test('a docs subfolder called skills still gets the home path', () => {
  const id = '.agents/docs/skills/setup.md'
  expect(render(id, bytes('@HOME@/docs'), home, notes)).toEqual(bytes(home + '/docs'))
  expect(unrender(id, bytes(home + '/docs'), home, notes)).toEqual(bytes('@HOME@/docs'))
})
