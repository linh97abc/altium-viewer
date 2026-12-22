// Bundle the MCP server into dist-mcp/: one .mjs file plus the native SVG rasterizer it loads.
import { cp, mkdir, readdir, rm } from 'node:fs/promises'
import { build } from 'esbuild'

const out = new URL('../dist-mcp/', import.meta.url).pathname
const modules = new URL('../node_modules/@resvg/', import.meta.url).pathname
await rm(out, { recursive: true, force: true })
await mkdir(`${out}node_modules/@resvg`, { recursive: true })
await build({
  entryPoints: [new URL('../src/mcp/server.ts', import.meta.url).pathname],
  outfile: `${out}altium-mcp.mjs`,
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
console.log(`MCP server: ${out}altium-mcp.mjs`)
