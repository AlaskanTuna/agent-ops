import { test, expect } from 'bun:test'
import { mkdtempSync, writeFileSync, rmSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { checks, hasSecret } from '../src/sync/checks'
import { scan } from '../src/sync/items'

test('checks report only the rule and path, including without gitleaks', () => {
  const home = mkdtempSync(join(tmpdir(), 'sync-checks-'))
  const id = '.agents/docs/a.md'
  mkdirSync(join(home, '.agents/docs'), { recursive: true })
  writeFileSync(join(home, '.agents/docs/a b.md'), 'ok')
  const token = 'gh' + 'p_' + 'secretdata'.repeat(3)
  const random = 'q7Rz2LmX9v' + 'KpT4wYc8Ns' + 'B3hJ6dFg'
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
    // Each of these held a real public skill.
    for (const text of [
      'const token' + ' = encodeBase64urlNoPadding(bytes)',
      'token' + ' = factory.createToken(type2.declaration.readonlyToken.kind)',
      'secret = random_id.tunnel_secret2.b64_std',
      'api_key' + '="your-api-key-goes-here-123"',
      'Use ANTHROPIC_AUTH_TOKEN as Bearer ' + 'authentication.',
      '-----BEGIN ' + 'PRIVATE KEY-----\n...\n-----END PRIVATE KEY-----'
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
      '-----BEGIN ' + 'OPENSSH PRIVATE KEY-----\n' + 'b3BlbnNzaC1r'.repeat(5),
      'Authorization: Bearer ' + random,
      'api_key = "' + random + '"',
      'password=abc12345678'
    ])
      expect(run(text)).toEqual({ rule: 'possible secret', file: id })
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

const part = 'q7Rz2L' + 'mX9vKp'
for (const [name, text] of [
  ['Discord', [part.repeat(2), part.slice(0, 6), part.repeat(3)].join('.')],
  ['SendGrid', ['SG', part.repeat(2).slice(0, 22), part.repeat(4).slice(0, 43)].join('.')],
  ['Bearer', 'Bearer ' + 'ya29.' + part.repeat(3)],
  ['Stripe', 'STRIPE_SECRET_KEY=' + 'sk_' + 'live_' + part.repeat(2)],
  ['AWS', 'AWS_SECRET_ACCESS_KEY=' + part.repeat(4).slice(0, 40)],
  ['PGP', '-----BEGIN ' + 'PGP PRIVATE KEY BLOCK-----\n\n' + part.repeat(4)],
  ['PGP with headers', '-----BEGIN ' + 'PGP PRIVATE KEY BLOCK-----\nVersion: 1\n\n' + part.repeat(4)],
  ['skill password', 'password=' + part + 'Xq4w']
])
  test('built-in checks hold ' + name, () => {
    expect(hasSecret(text)).toBeTrue()
  })

test('skill code and sample credentials are not held', () => {
  for (const text of [
    'const token = makeToken(x)',
    'api_key=' + '"your-key-here"',
    'Bearer ' + 'YOUR_TOKEN',
    'secret = random_id.tunnel_secret2.b64_std'
  ])
    expect(hasSecret(text)).toBeFalse()
})
