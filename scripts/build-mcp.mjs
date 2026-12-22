// Bundle the MCP server into dist-mcp/: the server, the script it runs to rasterize SVG, and the native
// module and fonts that script loads. The app uses the same fonts on Linux.
import { cp, mkdir, readdir, rm } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

/** Not `URL.pathname`: on Windows that is `/C:/...`, which is no path. */
const local = (path) => fileURLToPath(new URL(path, import.meta.url))
const out = local('../dist-mcp/')
const modules = local('../node_modules/@resvg/')
await rm(out, { recursive: true, force: true })
await mkdir(`${out}node_modules/@resvg`, { recursive: true })
await build({
  entryPoints: {
    'altium-mcp': local('../src/mcp/server.ts'),
    rasterize: local('../src/mcp/rasterize.ts'),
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
await cp(local('../assets/fonts/'), `${out}fonts`, { recursive: true })
console.log(`MCP server: ${out}altium-mcp.mjs`)
