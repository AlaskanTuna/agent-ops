import { readFileSync } from 'node:fs'

/** The refusal text for a brief that is unreadable, empty or only whitespace, or undefined when it is usable. */
export function briefProblem(path: string): string | undefined {
  let text: string
  try {
    text = readFileSync(path, 'utf8')
  } catch {
    return `cannot read brief ${path}`
  }
  if (text.trim() === '') return `brief ${path} is empty; write the task into it first`
  return undefined
}
