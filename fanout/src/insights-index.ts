import type { DuckDBConnection, DuckDBInstance } from '@duckdb/node-api'
import { chmodSync, existsSync, mkdirSync, rmSync, statSync } from 'node:fs'
import { join } from 'node:path'
// @ts-expect-error bun text import
import source from '../sql/transcripts.sql' with { type: 'text' }

export interface Index {
  dir: string
  glob: string
}
export const DAMAGED =
  /not a valid DuckDB|could not read enough bytes|checksum|corrupt|version number|schema_version.*does not exist/i
export const BUSY = 'insights: the index is busy; try again'
const quote = (path: string) => "'" + path.replaceAll("'", "''") + "'"
export function transcripts(paths: string[]) {
  return (source as string).replace('__TRANSCRIPTS__', () => '[' + paths.map(quote).join(',') + ']')
}

export async function openIndex(dir: string, open: (path: string) => Promise<DuckDBInstance>) {
  process.umask(0o077)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  chmodSync(dir, 0o700)
  const path = join(dir, 'insights.duckdb')
  const deadline = Date.now() + 5000
  for (;;) {
    const existing = existsSync(path)
    let db: DuckDBInstance | undefined
    try {
      db = await open(path)
      chmodSync(path, 0o600)
      if (!existing) return db
      using c = await db.connect()
      using version = await c.runAndReadAll('SELECT version FROM schema_version')
      if (version.currentRowCount === 1 && version.value(0, 0) === 1) return db
    } catch (err) {
      const message = String(err)
      if (/Could not set lock|Conflicting lock/i.test(message)) {
        if (Date.now() >= deadline) throw new Error(BUSY)
        await Bun.sleep(100)
        continue
      }
      if (!DAMAGED.test(message)) {
        db?.closeSync()
        throw err
      }
    }
    db?.closeSync()
    removeIndex(dir)
  }
}

export function removeIndex(dir: string) {
  for (const name of ['insights.duckdb.wal', 'insights.duckdb']) rmSync(join(dir, name), { force: true })
}

async function refresh(c: DuckDBConnection, glob: string, retry: boolean) {
  await c.run(`BEGIN;
    CREATE TABLE IF NOT EXISTS schema_version AS SELECT 1 AS version;
    CREATE TABLE IF NOT EXISTS files(path VARCHAR, inode UBIGINT, size BIGINT, mtime BIGINT);
    CREATE TABLE IF NOT EXISTS raw(path VARCHAR, sid VARCHAR, side BOOLEAN, ts TIMESTAMPTZ, id VARCHAR,
      fresh BIGINT, cached BIGINT, written BIGINT, output BIGINT)`)
  using saved = await c.runAndReadAll('SELECT * FROM files')
  const stale = new Map(saved.getRows().map(([path, ...stats]) => [String(path), stats.join(',')]))
  using listed = await c.runAndReadAll('SELECT file FROM glob(?)', [glob])
  const changed = new Map<string, string>()
  for (const [file] of listed.getRows()) {
    const path = String(file)
    const stat = statSync(path, { bigint: true, throwIfNoEntry: false })
    if (!stat?.isFile()) continue
    const stats = [stat.ino, stat.size, stat.mtimeNs].join(',')
    if (stale.get(path) === stats) stale.delete(path)
    else changed.set(path, stats)
  }
  if (stale.size) {
    const paths = [...stale.keys()].map(quote).join(',')
    await c.run(`DELETE FROM raw WHERE path IN (${paths}); DELETE FROM files WHERE path IN (${paths})`)
  }
  const paths = [...changed.keys()]
  for (let i = 0; i < paths.length; i += 128) {
    const batch = paths.slice(i, i + 128)
    try {
      await c.run('INSERT INTO raw ' + transcripts(batch))
    } catch (err) {
      if (!batch.some((path) => !existsSync(path))) throw err
      // A vanished input aborts DuckDB's transaction. Re-list before retrying.
      await c.run('ROLLBACK')
      return false
    }
    await c.run('INSERT INTO files VALUES ' + batch.map((path) => `(${quote(path)},${changed.get(path)})`).join(','))
  }
  await c.run('COMMIT')
  if (!retry && !listed.currentRowCount) throw new Error('IO Error: No files found that match the pattern ' + glob)
  return true
}

export async function updateIndex(c: DuckDBConnection, glob: string) {
  let retry = false
  while (!(await refresh(c, glob, retry))) retry = true
}
