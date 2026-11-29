import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { homeDir } from '../paths'

/**
 * A sibling harness runs the same CLI as its primary under a second account.
 * Same models, separate quota. The sibling's name is its own cooldown, lease
 * and ledger key (`codex2/x` never shares state with `codex/x`); routing
 * ranks it right after the primary row of the same model.
 */
export interface Sibling {
  /** Harness whose rows and behaviour the sibling reuses. */
  primary: string
  /** Account home, relative to $HOME. */
  home: string
  /** Env var that points the CLI at the account home. */
  envVar: string
}

const SIBLINGS: Record<string, Sibling> = {
  codex2: { primary: 'codex', home: '.codex-2', envVar: 'CODEX_HOME' }
}

export function siblingOf(harness: string): Sibling | undefined {
  return SIBLINGS[harness]
}

export function siblingHarnesses(): string[] {
  return Object.keys(SIBLINGS)
}

/** The primary harness for a sibling, else the harness itself. */
export function primaryHarness(harness: string): string {
  return SIBLINGS[harness]?.primary ?? harness
}

/** Absolute account home of a sibling harness. */
export function siblingHome(harness: string): string | undefined {
  const s = SIBLINGS[harness]
  return s ? join(homeDir(), s.home) : undefined
}

/** False for a sibling whose account home is missing; true for every other harness. */
export function harnessConfigured(harness: string): boolean {
  const dir = siblingHome(harness)
  return dir === undefined ? true : existsSync(dir)
}
