/** Reasoning levels from weakest to strongest. */
export const EFFORT_SCALE = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra']

export interface EffortRow {
  efforts: string[]
  effortsSupported: string[]
}

export type EffortResolution =
  | { effort: string; clamped?: false }
  | { effort: string; clamped: true; supported: string[] }
  | { refuse: 'none' }
  | { refuse: 'unknown'; supported: string[] }

const rank = (e: string): number => EFFORT_SCALE.indexOf(e)

/** Sort levels low to high. Levels off the scale keep their order, after the rest. */
export function orderEfforts(levels: string[]): string[] {
  const known = levels.filter((e) => rank(e) >= 0).sort((a, b) => rank(a) - rank(b))
  return [...known, ...levels.filter((e) => rank(e) < 0)]
}

/** What `--effort` may take: what the CLI reports when known, else the efforts column. */
export function allowedEfforts(row: EffortRow): string[] {
  return row.effortsSupported.length > 0 ? row.effortsSupported : row.efforts
}

/**
 * Map a requested level onto what the row allows. A supported level passes.
 * Any other level on the scale moves to the nearest allowed one, the next
 * lower first, the next higher when nothing is lower.
 */
export function resolveEffort(row: EffortRow, requested: string): EffortResolution {
  const allowed = allowedEfforts(row)
  if (allowed.length === 0) return { refuse: 'none' }
  const supported = orderEfforts(allowed)
  if (allowed.includes(requested)) return { effort: requested }
  const want = rank(requested)
  if (want < 0) return { refuse: 'unknown', supported }
  const onScale = supported.filter((e) => rank(e) >= 0)
  if (onScale.length === 0) return { refuse: 'unknown', supported }
  const lower = onScale.filter((e) => rank(e) < want)
  const effort = lower.length > 0 ? lower[lower.length - 1] : onScale[0]
  return { effort, clamped: true, supported }
}
