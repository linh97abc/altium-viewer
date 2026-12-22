import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { buffer, text } from 'node:stream/consumers'
import { fileURLToPath } from 'node:url'

// The built server has rasterize.mjs next to it; from source it is rasterize.ts.
const script = fileURLToPath(new URL(import.meta.url.endsWith('.ts') ? './rasterize.ts' : './rasterize.mjs', import.meta.url))

/**
 * Rasterize an SVG at the pixel size it declares.
 *
 * resvg aborts the process when it panics, which no try/catch or worker thread can stop,
 * so it runs in a process of its own and a crash becomes an ordinary error here.
 */
export async function renderPng(svg: string): Promise<Buffer> {
  const child = spawn(process.execPath, [script], { stdio: 'pipe', windowsHide: true })
  // A child that dies early breaks the pipe; its exit status below tells why.
  child.stdin.on('error', () => {})
  child.stdin.end(svg)
  const [png, log, [code, signal]] = await Promise.all([buffer(child.stdout), text(child.stderr), once(child, 'close')])
  if (code === 0) return png
  throw new Error(`Could not render the picture (${signal ?? `exit code ${code}`}): ${log.trim() || 'no details'}`)
}
