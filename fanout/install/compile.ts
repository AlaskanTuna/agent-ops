import { copyFileSync, cpSync, mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { VERSION } from '../src/version'

const {
  values: { out, arch = process.arch, version, pack, 'test-key': key, 'test-base': base }
} = parseArgs({
  options: {
    out: { type: 'string' },
    arch: { type: 'string' },
    version: { type: 'string' },
    pack: { type: 'string' },
    'test-key': { type: 'string' },
    'test-base': { type: 'string' }
  }
})
if (
  !out ||
  (pack && !version) ||
  (version !== undefined && !/^(0|[1-9]\d*)(\.(0|[1-9]\d*)){2}$/.test(version)) ||
  (arch !== 'x64' && arch !== 'arm64')
) {
  console.error('usage: bun fanout/install/compile.ts --out <dir> [--arch x64|arm64] [--version X.Y.Z --pack file]')
  process.exit(2)
}

const pkg = `@duckdb/node-bindings-linux-${arch}`
let bindings: string
try {
  bindings = dirname(require.resolve(`${pkg}/package.json`))
} catch {
  console.error(`Missing ${pkg}. Run bun install and compile on Linux ${arch}.`)
  process.exit(1)
}

// Releases are signed with the other half of this key, which only the publish job can use.
const PUBLIC_KEY = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIF9jE8rsYfAsp0Xe0rTpCIkDVt+BuIrYLuQACv8pllGi'
const lib = resolve(out, 'lib')
mkdirSync(lib, { recursive: true })
await Bun.build({
  entrypoints: [join(import.meta.dir, '../src/cli.ts')],
  define: {
    RELEASE_KEY: JSON.stringify(key ?? PUBLIC_KEY),
    RELEASE_BASE: JSON.stringify(base ?? 'https://github.com/AlaskanTuna/agent-ops/releases')
  },
  compile: {
    // The default x64 build needs AVX2, which some older machines and VMs lack.
    target: arch === 'x64' ? 'bun-linux-x64-baseline' : 'bun-linux-arm64',
    outfile: resolve(out, 'fanout'),
    autoloadDotenv: false,
    autoloadBunfig: false
  },
  plugins: [
    {
      name: 'duckdb',
      setup(b) {
        b.onLoad({ filter: /node-bindings\/duckdb\.js$/ }, () => ({
          loader: 'js',
          contents:
            "const {dirname,join}=require('node:path');const m={exports:{}};process.dlopen(m,join(dirname(process.execPath),'lib','duckdb.node'));module.exports=m.exports"
        }))
      }
    }
  ]
})
for (const file of ['duckdb.node', 'libduckdb.so', 'LICENSE']) {
  copyFileSync(join(bindings, file), join(lib, file))
}

const root = join(import.meta.dir, '../..')
for (const [from, to] of [
  ['bin/fanout-session-hook', 'fanout-session-hook'],
  ['bin/fanout-stop-hook', 'fanout-stop-hook'],
  ['install/update.sh', 'update.sh'],
  ['skill', 'skill'],
  ['systemd', 'systemd']
]) {
  cpSync(join(root, 'fanout', from), resolve(out, to), { recursive: true })
}
const git = (...args: string[]) =>
  Bun.spawnSync(['git', '-C', root, ...args])
    .stdout.toString()
    .trim()
const sha = git('rev-parse', '--short', 'HEAD')
const dirty = git('status', '--porcelain', '--untracked-files=no') !== ''
const now = new Date().toISOString()
const id = `${version ?? VERSION}-${sha}${dirty ? '-dirty' : ''}-${now.replace(/\D/g, '').slice(0, 14)}`
writeFileSync(
  resolve(out, 'BUILD'),
  `id=${id}\nversion=${version ?? VERSION}\nsha=${sha}\ndirty=${dirty}\nbuilt_at=${now.slice(0, 19)}Z\narch=${arch}\n`
)
if (pack) {
  const top = `agent-ops-${version}-linux-${arch}`
  const result = Bun.spawnSync(
    ['tar', '-czf', resolve(pack), '-C', resolve(out), '--transform', `s,^\\.,${top},`, '.'],
    { stderr: 'inherit' }
  )
  if (result.exitCode !== 0) process.exit(1)
}
console.log(`BUILD ${id} -> ${resolve(out)}`)
