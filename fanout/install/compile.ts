import { copyFileSync, mkdirSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { parseArgs } from 'node:util'

const {
  values: { out, arch = process.arch }
} = parseArgs({
  options: { out: { type: 'string' }, arch: { type: 'string' } }
})
if (!out || (arch !== 'x64' && arch !== 'arm64')) {
  console.error('usage: bun fanout/install/compile.ts --out <dir> [--arch x64|arm64]')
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

const lib = resolve(out, 'lib')
mkdirSync(lib, { recursive: true })
await Bun.build({
  entrypoints: [join(import.meta.dir, '../src/cli.ts')],
  compile: {
    target: `bun-linux-${arch}`,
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
