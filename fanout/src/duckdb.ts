import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { selfArgv } from './self'

export const DUCKDB_MISSING = 'DuckDB is not available (the ledger and run are unaffected)'
const LOAD_FAILED = 78

export async function runQuery(): Promise<number> {
  // Bun can auto-install external imports when the JS bundle runs outside a project.
  if (process.env.FANOUT_JS_BUNDLE === '1') return LOAD_FAILED
  const api = await import('@duckdb/node-api').catch(() => null)
  if (!api) return LOAD_FAILED
  const dir = mkdtempSync(join(tmpdir(), 'fanout-query-'))
  try {
    using db = await api.DuckDBInstance.create(':memory:', {
      threads: '2',
      memory_limit: '1GB',
      max_temp_directory_size: '2GB',
      temp_directory: dir,
      autoinstall_known_extensions: 'false',
      autoload_known_extensions: 'false'
    })
    using connection = await db.connect()
    using result = await connection.runAndReadAll(await Bun.stdin.text())
    console.log(JSON.stringify(result.getRowObjectsJson()))
    return 0
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err))
    return 1
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

function query(sql: string) {
  const env = { PATH: process.env.PATH ?? '' }
  const argv = selfArgv(['__query'], ['--no-env-file', '--no-install'])
  let proc = Bun.spawnSync(argv, { stdin: Buffer.from(sql), env })
  const fallback = proc.exitCode === LOAD_FAILED
  if (fallback) {
    try {
      proc = Bun.spawnSync(['duckdb', '-no-agent', '-json', '-c', sql], { env })
    } catch {
      throw new Error(DUCKDB_MISSING)
    }
  }
  if (proc.exitCode !== 0) {
    const reason = proc.stderr.toString().trim().split('\n')[0] || proc.signalCode || proc.exitCode
    throw new Error(`DuckDB query failed: ${reason}`)
  }
  const rows = JSON.parse(proc.stdout.toString().trim() || '[]') as Record<string, unknown>[]
  return { rows, backend: fallback ? 'command' : 'library' }
}

export function duckdbBackend(): string {
  return query('SELECT 1').backend
}

export async function duckdbJson(sql: string): Promise<Record<string, unknown>[]> {
  return query(sql).rows
}
