import { test, expect } from 'bun:test'
import { mkdtempSync, readdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { writeDurable } from '../src/durable'

test('a file left by a crash under the same process number does not block the next save', () => {
  const dir = mkdtempSync(join(tmpdir(), 'durable-'))
  const path = join(dir, 'state.json')
  const left = `${path}.${process.pid}.tmp`
  writeFileSync(left, 'half')
  writeDurable(path, 'one')
  // A link in that place is replaced, never followed.
  writeFileSync(join(dir, 'other'), 'mine')
  symlinkSync(join(dir, 'other'), left)
  writeDurable(path, 'two', 0o640)
  expect(readFileSync(path, 'utf8')).toBe('two')
  expect(statSync(path).mode & 0o777).toBe(0o640)
  expect(readFileSync(join(dir, 'other'), 'utf8')).toBe('mine')
  expect(readdirSync(dir).sort()).toEqual(['other', 'state.json'])
})
