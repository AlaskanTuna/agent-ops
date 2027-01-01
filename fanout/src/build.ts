import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { VERSION } from './version'
import { programDir } from './self'

/** The id build.sh stamped beside the bundle, or `source` when run from a checkout. */
export function buildId(): string {
  return field(/^id=(.+)$/m, programDir()) ?? 'source'
}

export function buildVersion(dir = programDir()) {
  return field(/^version=(.+)$/m, dir) ?? VERSION
}

function field(pattern: RegExp, dir: string) {
  try {
    return pattern.exec(readFileSync(join(dir, 'BUILD'), 'utf8'))?.[1]
  } catch {
    return undefined
  }
}
