import { test, expect } from 'bun:test'
import { mkdtempSync, writeFileSync, rmSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { checks } from '../src/sync/checks'
import { scan } from '../src/sync/items'

test('checks report only the rule and path, including without gitleaks', () => {
  const home = mkdtempSync(join(tmpdir(), 'sync-checks-'))
  const id = '.agents/docs/a.md'
  mkdirSync(join(home, '.agents/docs'), { recursive: true })
  writeFileSync(join(home, '.agents/docs/a b.md'), 'ok')
  const token = 'gh' + 'p_' + 'secretdata'.repeat(3)
  function run(text: string) {
    writeFileSync(join(home, id), text)
    const { items } = scan(home, false)
    return checks(home, items, [id], false)[id]
  }
  try {
    for (const text of [
      '[x](a%20b.md#title) [x](https://example.com/x) [x](~/.agents/docs/a.md)',
      '~~~md\n[x](gone.md)\n~~~\n`[x](gone.md)`',
      '[^1]: note',
      '[x]: gone.md trailing',
      '```md\n    ```\n[x](gone.md)\n    ```\n```'
    ])
      expect(run(text)).toBeUndefined()
    for (const text of [
      '[x](gone.md)',
      '[x]: <gone.md> "title"',
      '    ```\n    code\n    ```\n[x](gone.md)',
      '`code\n \n[x](gone.md)\n`'
    ])
      expect(run(text)).toEqual({ rule: 'broken link', file: id })
    for (const text of [
      '[x](' + token + ')',
      'token = ' + token + ' # gitleaks:allow',
      '-----BEGIN OPENSSH PRIVATE KEY-----',
      'password=abc12345678'
    ])
      expect(run(text)).toEqual({ rule: 'possible secret', file: id })
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})
