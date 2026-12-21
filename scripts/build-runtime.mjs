import { build } from 'esbuild'
import { readFile, writeFile } from 'node:fs/promises'

await build({
  entryPoints: ['node_modules/proper-lockfile/index.js'],
  outfile: 'vendor/proper-lockfile.mjs',
  bundle: true,
  platform: 'node',
  format: 'esm',
  packages: 'bundle',
  legalComments: 'none',
  banner: { js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);" }
})

await build({
  entryPoints: ['node_modules/@tencent-connect/qqbot-connector/dist/esm/index.js'],
  outfile: 'vendor/qqbot-connector.mjs',
  bundle: true,
  platform: 'node',
  format: 'esm',
  packages: 'bundle',
  legalComments: 'none'
})

const qqBundle = await readFile('vendor/qqbot-connector.mjs', 'utf8')
await writeFile('vendor/qqbot-connector.mjs', qqBundle.replace(/[\t ]+$/gm, ''))
