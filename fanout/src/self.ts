import { basename, dirname } from 'node:path'

// Bun embeds the entry point in the executable and still puts its virtual path in argv.
const compiled = import.meta.dir.startsWith('/$bunfs/')

export const commandName = basename(process.argv0) === 'agent-ops' ? 'agent-ops' : 'fanout'

export function selfArgv(args: string[], bunFlags: string[] = []): string[] {
  return compiled ? [process.execPath, ...args] : [process.execPath, ...bunFlags, process.argv[1], ...args]
}

export function programDir(): string {
  return compiled ? dirname(process.execPath) : import.meta.dir
}
