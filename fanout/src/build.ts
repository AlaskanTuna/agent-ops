import { readFileSync } from 'node:fs'
import { join } from 'node:path'

/** The id build.sh stamped beside the bundle, or `source` when run from a checkout. */
export function buildId(): string {
  try {
    return /^id=(.+)$/m.exec(readFileSync(join(import.meta.dir, 'BUILD'), 'utf8'))?.[1] ?? 'source'
  } catch {
    return 'source'
  }
}
