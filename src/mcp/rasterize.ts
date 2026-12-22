/** Child process of png.ts: SVG on stdin, PNG on stdout. */
import { buffer } from 'node:stream/consumers'
import { Resvg } from '@resvg/resvg-js'
import { fontFiles, withFallbackFonts } from './fonts.ts'

try {
  const svg = (await buffer(process.stdin)).toString('utf8')
  const width = Number(/ width="([\d.]+)"/.exec(svg)?.[1] ?? 1568)
  const image = new Resvg(withFallbackFonts(svg), {
    fitTo: { mode: 'width', value: Math.max(1, Math.round(width)) },
    font: { loadSystemFonts: true, fontFiles },
  })
  process.stdout.write(image.render().asPng())
} catch (error) {
  process.stderr.write(error instanceof Error ? error.message : String(error))
  process.exitCode = 1
}
