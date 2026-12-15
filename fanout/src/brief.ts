import { readFileSync } from 'node:fs'

/** The refusal text for a brief that is unreadable, empty, only whitespace or damaged, or undefined when it is usable. */
export function briefProblem(path: string): string | undefined {
  let text: string
  try {
    text = readFileSync(path, 'utf8')
  } catch {
    return `cannot read brief ${path}`
  }
  if (text.includes('\0')) return `brief ${path} holds NUL bytes (damaged by a crash); write it again`
  if (text.trim() === '') return `brief ${path} is empty; write the task into it first`
  return undefined
}
