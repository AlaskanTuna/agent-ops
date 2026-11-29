import { test, expect } from 'bun:test'
import { appendFileSync, mkdirSync, readdirSync, readFileSync, utimesSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { sandbox } from './helpers/sandbox'

const NOW = '2026-11-20T01:00:00Z'
const NUL_LINE = Buffer.alloc(64, 0)

function runArgs(sb: ReturnType<typeof sandbox>) {
  return [
    'run',
    '--brief',
    sb.brief('Rename foo in a.txt to bar, nothing else.'),
    '--dir',
    sb.repo,
    '--kind',
    'transcribe'
  ]
}

function eventsFile(sb: ReturnType<typeof sandbox>): string {
  return join(sb.home, 'events', '2026-11.jsonl')
}

function sidecars(sb: ReturnType<typeof sandbox>): string[] {
  return readdirSync(join(sb.home, 'events')).filter((f) => f.includes('.corrupt-'))
}

function ageFile(path: string, ms: number): void {
  const t = new Date(Date.parse(NOW) - ms)
  utimesSync(path, t, t)
}

test('a NUL-only ledger line is skipped without a word', async () => {
  const sb = sandbox().at(NOW)
  const first = await sb.fanout(runArgs(sb))
  expect(first.code).toBe(0)
  appendFileSync(eventsFile(sb), Buffer.concat([NUL_LINE, Buffer.from('\n')]))
  const r = await sb.fanout(runArgs(sb))
  expect(r.code).toBe(0)
  expect(r.stderr).toBe('')
  expect(sb.ledger().filter((e) => e.event === 'job_end')).toHaveLength(2)
  const report = await sb.fanout(['report'])
  expect(report.code).toBe(0)
  expect(report.stderr).toBe('')
}, 60000)

test('housekeeping drops NUL and garbage lines and keeps a sidecar of the removed bytes', async () => {
  const sb = sandbox().at(NOW)
  await sb.fanout(runArgs(sb))
  const file = eventsFile(sb)
  const goodBefore = readFileSync(file)
  const garbage = Buffer.from('{not json at all\n')
  const nulLine = Buffer.concat([NUL_LINE, Buffer.from('\n')])
  appendFileSync(file, nulLine)
  appendFileSync(file, garbage)
  const tail = JSON.stringify({ v: 1, ts: '2026-11-20T00:30:00.000Z', event: 'upkeep', step: 'x' }) + '\n'
  appendFileSync(file, tail)
  ageFile(file, 3600 * 1000)
  const r = await sb.fanout(['upkeep', '--only', 'housekeeping'])
  expect(r.code).toBe(0)
  // the file is back to the good lines plus the valid line that followed the damage
  // (the upkeep run then appends its own events)
  expect(
    readFileSync(file)
      .toString()
      .startsWith(goodBefore.toString() + tail)
  ).toBe(true)
  expect(readFileSync(file).includes(0)).toBe(false)
  const found = sidecars(sb)
  expect(found).toHaveLength(1)
  expect(found[0]).toMatch(/^2026-11\.jsonl\.corrupt-\d{8}T\d{6}Z$/)
  expect(readFileSync(join(sb.home, 'events', found[0]))).toEqual(Buffer.concat([nulLine, garbage]))
  // a second pass finds nothing to repair and leaves one sidecar
  const again = await sb.fanout(['upkeep', '--only', 'housekeeping'])
  expect(again.code).toBe(0)
  expect(sidecars(sb)).toHaveLength(1)
}, 60000)

test('a valid event written after a run of NULs is kept, the NULs are not', async () => {
  const sb = sandbox().at(NOW)
  mkdirSync(join(sb.home, 'events'), { recursive: true })
  const event = JSON.stringify({ v: 1, ts: '2026-11-20T00:30:00.000Z', event: 'upkeep', step: 'kept' }) + '\n'
  const damaged = Buffer.concat([Buffer.alloc(16, 0), Buffer.from(event)])
  writeFileSync(eventsFile(sb), damaged)
  ageFile(eventsFile(sb), 3600 * 1000)
  const r = await sb.fanout(['upkeep', '--only', 'housekeeping'])
  expect(r.code).toBe(0)
  expect(readFileSync(eventsFile(sb)).toString().startsWith(event)).toBe(true)
  expect(readFileSync(eventsFile(sb)).includes(0)).toBe(false)
  expect(readFileSync(join(sb.home, 'events', sidecars(sb)[0]))).toEqual(damaged)
}, 60000)

test('a file written to in the last minute is left alone', async () => {
  const sb = sandbox().at(NOW)
  mkdirSync(join(sb.home, 'events'), { recursive: true })
  const content = Buffer.concat([NUL_LINE, Buffer.from('\n')])
  writeFileSync(eventsFile(sb), content)
  ageFile(eventsFile(sb), 5 * 1000)
  const r = await sb.fanout(['upkeep', '--only', 'housekeeping'])
  expect(r.code).toBe(0)
  expect(readFileSync(eventsFile(sb)).subarray(0, content.length)).toEqual(content)
  expect(sidecars(sb)).toEqual([])
}, 60000)

test('a clean ledger gets no sidecar', async () => {
  const sb = sandbox().at(NOW)
  await sb.fanout(runArgs(sb))
  ageFile(eventsFile(sb), 3600 * 1000)
  const before = readFileSync(eventsFile(sb))
  const r = await sb.fanout(['upkeep', '--only', 'housekeeping'])
  expect(r.code).toBe(0)
  expect(readFileSync(eventsFile(sb)).subarray(0, before.length)).toEqual(before)
  expect(sidecars(sb)).toEqual([])
}, 60000)
