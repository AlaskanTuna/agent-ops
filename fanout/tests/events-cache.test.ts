import { test, expect } from 'bun:test'
import { join } from 'node:path'
import { sandbox } from './helpers/sandbox'

test('the cached history shows lines added by this process and by another one', () => {
  const sb = sandbox()
  const script = `
    const { appendEvent, readEvents } = await import(${JSON.stringify(join(import.meta.dir, '../src/events.ts'))})
    const { appendFileSync } = await import('node:fs')
    const line = (id) => ({ v: 1, ts: '2026-11-15T01:00:00.000Z', event: 'note', id })
    const counts = []
    const count = () => counts.push(readEvents(0).length)
    count()
    appendEvent(line('a')); count(); count()
    appendFileSync(process.env.FANOUT_HOME + '/events/2026-11.jsonl', JSON.stringify(line('b')) + '\\n'); count()
    counts.push(readEvents(Date.parse('2026-12-01')).length)
    console.log(JSON.stringify(counts))`
  const p = Bun.spawnSync([process.execPath, '-e', script], {
    env: { ...process.env, HOME: sb.home, FANOUT_HOME: sb.home },
    stderr: 'inherit'
  })
  expect(JSON.parse(p.stdout.toString())).toEqual([0, 1, 1, 2, 0])
})
