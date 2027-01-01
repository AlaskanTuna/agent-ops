import { afterEach, beforeEach, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { locked, pruneBackups, readState, recordSeen, stateDir, writeState } from '../src/sync/state'
import { makeKey } from '../src/sync/trust'
import { SyncError } from '../src/sync/types'

const home = process.env.HOME
beforeEach(() => {
  process.env.HOME = mkdtempSync(join(tmpdir(), 'sync-state-'))
})
afterEach(() => {
  rmSync(process.env.HOME!, { recursive: true, force: true })
  process.env.HOME = home
})

test('setup, active, journal and notices reject damage without revealing it', () => {
  const setup = {
    role: 'receiver',
    address: 'git@example.com:ops',
    setup: 'abc',
    key: 1,
    publicKey: 'public'
  } as const
  const manifest = { schema: 1, setup: 'abc', key: 1, revision: 1, items: {} } as const
  const active = { manifest, last: {}, owned: [], kept: [], held: [], transaction: '123' }
  const journal = { active, steps: [] }
  const notice = { messages: ['sync paused'] }
  for (const key of ['setup', 'active', 'journal', 'notice'] as const) {
    expect(readState(key)).toBeUndefined()
    const value = { setup, active, journal, notice }[key]
    writeState(key, value)
    expect(readState(key)).toEqual(value)
    const path = join(stateDir(), key + '.json')
    expect(statSync(path).mode & 0o777).toBe(0o600)
    for (const bad of ['{"private"', JSON.stringify({ ...value, private: true }), '{}', 'null', '[]']) {
      writeFileSync(path, bad)
      expect(() => readState(key)).toThrow(SyncError)
      expect(() => readState(key)).toThrow(/^(?!.*private).*agent-ops sync/)
    }
  }
  expect(statSync(stateDir()).mode & 0o777).toBe(0o700)
  expect(() => writeState('journal', { active, steps: [{ id: '../outside', before: null, after: null }] })).toThrow(
    SyncError
  )
})

test('lock spans awaits, rejects a live writer and takes over a dead or empty lock', async () => {
  for (const owner of ['', JSON.stringify({ pid: process.pid, startTicks: 1 })]) {
    mkdirSync(stateDir(), { recursive: true })
    writeFileSync(join(stateDir(), 'lock'), owner)
    await locked(async () => {
      await Promise.resolve()
      await expect(locked(async () => 42)).rejects.toThrow(SyncError)
    })
  }
})

test('prune only known backup folders, newest ten survive', () => {
  const dir = join(stateDir(), 'backups')
  for (let i = 1; i <= 12; i++) mkdirSync(join(dir, String(i)), { recursive: true })
  mkdirSync(join(dir, 'mine'))
  pruneBackups()
  expect(readdirSync(dir).sort()).toEqual(['10', '11', '12', '3', '4', '5', '6', '7', '8', '9', 'mine'])
})

test('join and new key state keep revision history separate by setup and key', () => {
  const joined = { revision: 2, hash: 'a'.repeat(64) }
  const setup = { setup: 'one', key: 1, address: '/remote', publicKey: makeKey(join(process.env.HOME!, 'sign')) }
  writeState('setup', { ...setup, role: 'receiver', paused: true, joined })
  expect(readState('setup')?.joined).toEqual(joined)
  const previous = { ...setup, ...joined }
  writeState('setup', { ...setup, key: 2, role: 'source', previous })
  expect(readState('setup')?.previous).toEqual(previous)
  expect(() => writeState('setup', { ...setup, role: 'receiver', previous })).toThrow(SyncError)
  expect(() => writeState('setup', { ...setup, role: 'receiver', joined: { ...joined, hash: 'bad' } })).toThrow(
    SyncError
  )
  recordSeen('one', 1, 2, joined.hash)
  recordSeen('one', 2, 2, joined.hash)
  recordSeen('two', 1, 2, joined.hash)
  recordSeen('one', 1, 3, joined.hash)
  expect(() => recordSeen('one', 1, 2, joined.hash)).toThrow(SyncError)
  expect(() => recordSeen('one', 1, 3, 'b'.repeat(64))).toThrow(SyncError)
  expect(readState('seen')).toEqual({ one: { 1: { ...joined, revision: 3 }, 2: joined }, two: { 1: joined } })
  writeFileSync(join(stateDir(), 'seen.json'), '{"one":{"1":{"revision":3}}}')
  expect(() => readState('seen')).toThrow(SyncError)
})

test('missing flock names the program and a retry command', async () => {
  const path = process.env.PATH
  try {
    process.env.PATH = process.env.HOME
    await expect(locked(() => 42)).rejects.toThrow(/flock.*agent-ops sync/)
  } finally {
    process.env.PATH = path
  }
})
