import { Resvg } from '@resvg/resvg-js'

/** Rasterize an SVG at the pixel size it declares. */
export function renderPng(svg: string): Buffer {
  const width = Number(/ width="([\d.]+)"/.exec(svg)?.[1] ?? 1568)
  const image = new Resvg(svg, {
    fitTo: { mode: 'width', value: Math.max(1, Math.round(width)) },
    font: { loadSystemFonts: true },
  })
  return Buffer.from(image.render().asPng())
}
