import { accounts } from './accounts'

/** The full harness name for a short one (`cc` is `claude`); any other name unchanged. */
export function fullHarness(name: string): string {
  const aliases = new Map(
    accounts()
      .filter((a) => a.alias)
      .map((a) => [a.alias, a.id])
  )
  return aliases.get(name) ?? name
}

/** `cc/<model>` as `claude/<model>`; a bare model id or any other harness unchanged. */
export function fullModelSpec(spec: string): string {
  const slash = spec.indexOf('/')
  return slash < 0 ? spec : fullHarness(spec.slice(0, slash)) + spec.slice(slash)
}
