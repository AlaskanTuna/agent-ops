import { existsSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { parseTree, type Node, type ParseError } from 'jsonc-parser'
import { appDir, homeDir } from '../paths'

export function sameTarget(path: string, wanted: string) {
  if (path === wanted) return true
  try {
    return realpathSync(path) === realpathSync(wanted)
  } catch {
    return false
  }
}

const commands = { Stop: 'fanout-stop-hook', SessionStart: 'fanout-session-hook' }
const command = (file: string) => join(appDir(), 'active', file)
export const setupFiles = () => [join(appDir(), 'skill/SKILL.md'), ...Object.values(commands).map(command)]
export const manual = () =>
  'Keep settings.json. Add command hooks by hand with a 5 second timeout. ' +
  Object.entries(commands)
    .map(([event, file]) => event + ' ' + command(file))
    .join(', ')

function field(obj: Node, key: string) {
  if (obj.type !== 'object') throw Error()
  const matches = obj.children!.filter((p) => p.children![0].value === key)
  if (matches.length > 1) throw Error()
  return matches[0]?.children?.[1]
}

function contains(groups: Node, file: string) {
  if (groups.type !== 'array') throw Error()
  let found = false
  for (const group of groups.children!) {
    const hooks = field(group, 'hooks')
    if (hooks?.type !== 'array') throw Error()
    for (const hook of hooks.children!) {
      const type = field(hook, 'type')
      if (type?.type !== 'string') throw Error()
      if (type.value !== 'command') continue
      const cmd = field(hook, 'command')
      if (cmd?.type !== 'string') throw Error()
      const path = String(cmd.value)
        .trim()
        .replace(/^(['"])(.*)\1$/, '$2')
        .replace(/^~\//, homeDir() + '/')
      const old = join(homeDir(), '.local/lib/agent-ops/fanout/current', file)
      if (
        path === file ||
        sameTarget(path, command(file)) ||
        sameTarget(path, old) ||
        (path.endsWith('/' + file) && existsSync(path))
      )
        found = true
    }
  }
  return found
}

// Insert after the last value. Leave trailing commas, comments and whitespace in place.
function append(text: string, parent: Node, value: unknown, key?: string) {
  const last = parent.children!.at(-1)
  const at = last ? last.offset + last.length : parent.offset + 1
  const newline = text.includes('\r\n') ? '\r\n' : '\n'
  const indent = /\n([ \t]+)"/.exec(text)?.[1] ?? '  '
  const lineIndent = (offset: number) => text.slice(text.lastIndexOf('\n', offset) + 1, offset).match(/^[ \t]*/)![0]
  const prefix = last ? lineIndent(last.offset) : lineIndent(parent.offset) + indent
  const multiline = text.slice(parent.offset, parent.offset + parent.length).includes('\n')
  const raw = (key ? JSON.stringify(key) + ': ' : '') + JSON.stringify(value, null, multiline ? indent : undefined)
  const insertion = multiline ? newline + prefix + raw.replaceAll('\n', newline + prefix) : (last ? ' ' : '') + raw
  return text.slice(0, at) + (last ? ',' : '') + insertion + text.slice(at)
}

export function mergeSettings(text: string) {
  try {
    for (const [event, file] of Object.entries(commands)) {
      const errors: ParseError[] = []
      const root = parseTree(text, errors, { allowTrailingComma: true })
      if (!root || errors.length) return
      const hooks = field(root, 'hooks')
      const groups = hooks && field(hooks, event)
      if (groups && contains(groups, file)) continue
      const path = command(file)
      const cmd = /^[\w./-]+$/.test(path) ? path : "'" + path.replaceAll("'", "'\\''") + "'"
      const group = {
        hooks: [
          {
            type: 'command',
            command: cmd,
            timeout: 5,
            ...(event === 'Stop' ? { statusMessage: 'Fanout report check' } : {})
          }
        ]
      }
      text = groups
        ? append(text, groups, group)
        : hooks
          ? append(text, hooks, [group], event)
          : append(text, root, { [event]: [group] }, 'hooks')
    }
    return text
  } catch {
    return undefined
  }
}
