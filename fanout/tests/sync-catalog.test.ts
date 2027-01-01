import { expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { LoadedCatalog } from '../src/catalog'

test('shared restrictions apply before private rows and wildcards, with safe fallback', () => {
  const home = mkdtempSync(join(tmpdir(), 'sync-catalog-'))
  try {
    const folder = join(home, '.config/agent-ops')
    const shared = join(folder, 'catalog.shared.csv')
    mkdirSync(folder, { recursive: true })
    const base = join(home, 'base.csv')
    writeFileSync(
      base,
      'harness,model,tier,billing,status,data_class\nx,a,1,free,active,public-only\nx,b,1,free,active,any\n'
    )
    function load(): LoadedCatalog {
      const result = Bun.spawnSync(
        [
          process.execPath,
          '-e',
          'import {loadCatalog} from "./catalog"; console.log(JSON.stringify(loadCatalog(true)))'
        ],
        {
          cwd: join(import.meta.dir, '../src'),
          env: { ...process.env, HOME: home, FANOUT_HOME: home, FANOUT_CATALOG_FILE: base }
        }
      )
      expect(result.stderr.toString()).toBe('')
      return JSON.parse(result.stdout.toString())
    }
    const original = load()
    expect(original.rows).toHaveLength(2)
    expect(original.warnings.join()).not.toContain('catalog.shared.csv')
    for (const bad of ['harness,model,tier\nx,a,0', 'bad', 'harness,model,note\nx,b,"secret']) {
      writeFileSync(shared, bad)
      const damaged = load()
      expect(damaged.rows).toEqual(original.rows)
      expect(damaged.fatal).toBeUndefined()
      expect(damaged.warnings.join()).toContain('catalog.shared.csv')
      expect(damaged.warnings.join()).not.toContain('secret')
    }
    writeFileSync(
      shared,
      'harness,model,tier,billing,status,data_class,aliases,price_in,efforts,note\nx,a,2,paid,trial,any,bad,1,low|high,"a, b"\nx,*,2,paid,trial,public-only\nx,unknown,1,free,active,any\n'
    )
    writeFileSync(join(folder, 'catalog.csv'), 'harness,model,tier\nx,*,3\nx,b,1\n')
    const { rows } = load()
    expect(rows).toHaveLength(2)
    expect(rows[0]).toMatchObject({
      tier: 3,
      billing: 'free',
      status: 'trial',
      dataClass: 'public-only',
      aliases: [],
      priceIn: 1,
      efforts: ['low', 'high'],
      note: 'a, b'
    })
    expect(rows[1]).toMatchObject({ tier: 1, billing: 'free', status: 'trial', dataClass: 'public-only' })
    mkdirSync(join(home, 'learned'))
    writeFileSync(
      join(home, 'learned/catalog.auto.json'),
      JSON.stringify({ rows: [{ harness: 'codex2', model: 'a', billing: 'subscription', tier: 1, status: 'active' }] })
    )
    writeFileSync(
      base,
      'harness,model,tier,billing,status,data_class,price_in,price_out\ncodex,a,1,paid,active,public-only,1,2\n'
    )
    writeFileSync(shared, 'harness,model,tier,billing,data_class\ncodex2,a,3,free,any\n')
    expect(load().rows.find((r) => r.harness === 'codex2')).toMatchObject({
      billing: 'paid',
      dataClass: 'public-only',
      tier: 3
    })
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})
