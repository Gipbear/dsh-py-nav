import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import * as esbuild from 'esbuild'

const __dirname = dirname(fileURLToPath(import.meta.url))
const rootDir = resolve(__dirname, '..')
const libDir = resolve(rootDir, 'lib')
const pkg = JSON.parse(readFileSync(resolve(rootDir, 'package.json'), 'utf8'))

mkdirSync(libDir, { recursive: true })

// 1. Build Node.js Host plugin (ESM)
await esbuild.build({
  entryPoints: [resolve(rootDir, 'src/host/index.ts')],
  outfile: resolve(libDir, 'index.js'),
  bundle: true,
  platform: 'node',
  target: 'node22',
  format: 'esm',
  sourcemap: true,
  external: ['@deepseek-ai/cordis', '@deepseek-ai/schemastery'],
})

// 2. Build Browser Client plugin wrapped in DSH's window.__ModuleLoader__.load({ id, factory }) protocol
const clientResult = await esbuild.build({
  entryPoints: [resolve(rootDir, 'src/client/index.tsx')],
  bundle: true,
  write: false,
  platform: 'browser',
  target: ['es2022'],
  format: 'cjs',
  jsx: 'automatic',
  sourcemap: false,
  minify: true,
  loader: {
    '.css': 'text',
    '.ttf': 'dataurl',
    '.woff': 'dataurl',
    '.woff2': 'dataurl',
  },
  external: [
    'react',
    'react/jsx-runtime',
    'react-dom',
    'react-dom/client',
    '@deepseek-ai/cordis',
  ],
  define: {
    'process.env.NODE_ENV': '"production"',
  },
})

const rawClientCode = clientResult.outputFiles[0].text
const wrappedClientCode = [
  `window.__ModuleLoader__.load({id:${JSON.stringify(pkg.name)},factory:function(require){`,
  `var module={exports:{}};var exports=module.exports;`,
  rawClientCode,
  `return module.exports;`,
  `}});`,
  '',
].join('\n')

writeFileSync(resolve(libDir, 'client.js'), wrappedClientCode, 'utf8')

console.log(
  `Built ${pkg.name}: lib/index.js + lib/client.js (${(Buffer.byteLength(wrappedClientCode) / 1024).toFixed(1)} KB)`,
)
