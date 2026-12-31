const ALIASES: Record<string, string> = { cc: 'claude', cc2: 'claude2' }

/** The full harness name for a short one (`cc` is `claude`); any other name unchanged. */
export function fullHarness(name: string): string {
  return ALIASES[name] ?? name
}

/** `cc/<model>` as `claude/<model>`; a bare model id or any other harness unchanged. */
export function fullModelSpec(spec: string): string {
  const slash = spec.indexOf('/')
  return slash < 0 ? spec : fullHarness(spec.slice(0, slash)) + spec.slice(slash)
}
