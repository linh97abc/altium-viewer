import { type Box, boxCorners, boxOf, growBox, type Pt, SHEET_MARGIN } from './geometry.ts'
import type { Net } from './netlist.ts'
import type { Component } from './project.ts'
import type { Sheet } from './sheet.ts'

const HIGHLIGHT = '#e6007a'

export interface SheetFocus {
  nets?: Net[]
  components?: Component[]
  /** A place to ring, such as that of a problem. */
  spot?: Pt
}

const n = (value: number) => Number(value.toFixed(2))
export const sheetX = (x: number) => x + SHEET_MARGIN
export const sheetY = (sheet: Sheet, y: number) => sheet.height - y + SHEET_MARGIN

/** SVG fragment, in the coordinates of the rendered sheet, that marks nets and components. */
export function sheetOverlay(sheet: Sheet, sheetIndex: number, focus: SheetFocus): string {
  const parts: string[] = []
  for (const net of focus.nets ?? []) {
    for (const geometry of net.geometry) {
      if (geometry.sheet !== sheetIndex) continue
      for (const wire of geometry.wires) {
        const points = wire.map((p) => `${n(sheetX(p.x))},${n(sheetY(sheet, p.y))}`).join(' ')
        parts.push(`<polyline points="${points}" fill="none" stroke="${HIGHLIGHT}" stroke-width="5" stroke-opacity="0.55"/>`)
      }
      for (const p of geometry.points) {
        parts.push(
          `<circle cx="${n(sheetX(p.x))}" cy="${n(sheetY(sheet, p.y))}" r="5" fill="${HIGHLIGHT}" fill-opacity="0.55"/>`,
        )
      }
    }
  }
  for (const component of focus.components ?? []) {
    for (const place of component.places) {
      if (place.sheet !== sheetIndex) continue
      const box = growBox(place.box, 6)
      parts.push(
        `<rect x="${n(sheetX(box.minX))}" y="${n(sheetY(sheet, box.maxY))}" width="${n(box.maxX - box.minX)}" height="${n(box.maxY - box.minY)}" rx="4" fill="${HIGHLIGHT}" fill-opacity="0.08" stroke="${HIGHLIGHT}" stroke-width="2.5"/>`,
      )
    }
  }
  if (focus.spot) {
    const at = `cx="${n(sheetX(focus.spot.x))}" cy="${n(sheetY(sheet, focus.spot.y))}"`
    parts.push(`<circle ${at} r="16" fill="${HIGHLIGHT}" fill-opacity="0.08" stroke="${HIGHLIGHT}" stroke-width="2.5"/>`)
  }
  return `<g stroke-linecap="round" stroke-linejoin="round">${parts.join('')}</g>`
}

/** Area of a sheet that contains everything in focus, in schematic coordinates. */
export function focusBox(sheetIndex: number, focus: SheetFocus): Box | undefined {
  const points: Pt[] = []
  for (const component of focus.components ?? []) {
    for (const place of component.places) if (place.sheet === sheetIndex) points.push(...boxCorners(place.box))
  }
  for (const net of focus.nets ?? []) {
    for (const geometry of net.geometry) {
      if (geometry.sheet === sheetIndex) points.push(...geometry.wires.flat(), ...geometry.points)
    }
  }
  if (focus.spot) points.push(focus.spot)
  return boxOf(points)
}

/** The clips altiumts puts on the sheet and on each text frame. */
const SHEET_CLIPS = / clip-path="url\(#altium-(?:sheet-paper|text-frame-[^)"]*)\)"/g

/** Insert an overlay, optionally crop, and set the output size of a rendered SVG. */
export function composeSvg(svg: string, options: { overlay?: string; crop?: Box; longestSide?: number }): string {
  const viewBox = /viewBox="([-\d.]+) ([-\d.]+) ([\d.]+) ([\d.]+)"/.exec(svg)
  if (!viewBox) return svg
  const crop = options.crop ?? {
    minX: Number(viewBox[1]),
    minY: Number(viewBox[2]),
    maxX: Number(viewBox[1]) + Number(viewBox[3]),
    maxY: Number(viewBox[2]) + Number(viewBox[4]),
  }
  const width = crop.maxX - crop.minX
  const height = crop.maxY - crop.minY
  const scale = options.longestSide ? options.longestSide / Math.max(width, height) : 1
  const head = svg
    .slice(0, svg.indexOf('>') + 1)
    .replace(/ width="[^"]*"/, ` width="${n(width * scale)}"`)
    .replace(/ height="[^"]*"/, ` height="${n(height * scale)}"`)
    .replace(viewBox[0], `viewBox="${n(crop.minX)} ${n(crop.minY)} ${n(width)} ${n(height)}"`)
  let body = svg.slice(svg.indexOf('>') + 1)
  // resvg panics on clipped content that lies too far outside the view. Without the clips, text may
  // stick out of its frame a little, so whole sheets keep them.
  if (options.crop) body = body.replace(SHEET_CLIPS, '')
  if (!options.overlay) return head + body
  const end = body.lastIndexOf('</svg>')
  return `${head}${body.slice(0, end)}${options.overlay}</svg>`
}

/** Strip the outer <svg> so a rendering can be nested in another one with the same viewBox. */
export const svgBody = (svg: string) => svg.slice(svg.indexOf('>') + 1, svg.lastIndexOf('</svg>'))
