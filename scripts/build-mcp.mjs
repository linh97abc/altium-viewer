// Bundle the MCP server into dist-mcp/: the server, the script it runs to rasterize SVG, and the native
// module and fonts that script loads. The app uses the same fonts on Linux.
import { cp, mkdir, readdir, rm } from 'node:fs/promises'
import { build } from 'esbuild'

const out = new URL('../dist-mcp/', import.meta.url).pathname
const modules = new URL('../node_modules/@resvg/', import.meta.url).pathname
await rm(out, { recursive: true, force: true })
await mkdir(`${out}node_modules/@resvg`, { recursive: true })
await build({
  entryPoints: {
    'altium-mcp': new URL('../src/mcp/server.ts', import.meta.url).pathname,
    rasterize: new URL('../src/mcp/rasterize.ts', import.meta.url).pathname,
  },
  outdir: out,
  outExtension: { '.js': '.mjs' },
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node20',
  external: ['@resvg/resvg-js'],
  // Bundled CommonJS dependencies still call require().
  banner: {
    js: "import { createRequire as __createRequire } from 'node:module'; const require = __createRequire(import.meta.url);",
  },
  logLevel: 'warning',
})
for (const name of await readdir(modules)) {
  await cp(`${modules}${name}`, `${out}node_modules/@resvg/${name}`, { recursive: true })
}
await cp(new URL('../assets/fonts/', import.meta.url).pathname, `${out}fonts`, { recursive: true })
console.log(`MCP server: ${out}altium-mcp.mjs`)
