/** What the copy commands put on the clipboard. Tables are tab-separated, so they paste into a spreadsheet. */
import type { Pt } from '../core/geometry.ts'
import type { Net } from '../core/netlist.ts'
import type { Component } from '../core/project.ts'

const table = (rows: string[][]) => rows.map((row) => row.map((cell) => cell.replace(/\s+/g, ' ')).join('\t')).join('\n')

export const componentText = (component: Component) => [component.designator, component.value].filter(Boolean).join(' ')

export const componentPins = (component: Component) =>
  table([['Chân', 'Tên', 'Net'], ...component.pins.map((pin) => [pin.number, pin.name, pin.net])])

export const netPins = (net: Net, valueOf: (designator: string) => string) =>
  table([
    ['Chân', 'Tên', 'Giá trị'],
    ...net.pins.map((pin) => [`${pin.designator}.${pin.pin}`, pin.pinName, valueOf(pin.designator)]),
  ])

/** Width of a line of text, in the units of the font size. */
export type Measure = (text: string, font: { family: string; size: number; bold: boolean; italic: boolean }) => number

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" }
const unescape = (text: string) => text.replace(/&(amp|lt|gt|quot|apos);/g, (_, name: string) => ENTITIES[name]!)

/** How far a line reaches above and below its anchor, in font sizes. */
const REACH: Record<string, [above: number, below: number]> = {
  'text-after-edge': [1.2, 0],
  central: [0.6, 0.6],
  hanging: [0, 1.2],
}

/** The line of text at a point of a rendered sheet, in the coordinates of its SVG. */
export function textAt(svg: string, at: Pt, measure: Measure): string | undefined {
  let found: { area: number; text: string } | undefined
  for (const [, head, body] of svg.matchAll(/<text ([^>]*)>([\s\S]*?)<\/text>/g)) {
    const attribute = (name: string) => new RegExp(`(?:^| )${name}="([^"]*)"`).exec(head!)?.[1]
    const size = Number(attribute('font-size') ?? 10)
    const moved = /translate\(([-\d.]+) ([-\d.]+)\)(?: rotate\(([-\d.]+)\))?/.exec(attribute('transform') ?? '')
    const x = Number(moved?.[1] ?? attribute('x') ?? 0)
    const y = Number(moved?.[2] ?? attribute('y') ?? 0)
    // Undo the rotation of the text, then compare in its own axes.
    const angle = (-Number(moved?.[3] ?? 0) * Math.PI) / 180
    const along = (at.x - x) * Math.cos(angle) - (at.y - y) * Math.sin(angle)
    const down = (at.x - x) * Math.sin(angle) + (at.y - y) * Math.cos(angle)
    const [above, below] = REACH[attribute('dominant-baseline') ?? ''] ?? [0.95, 0.25]
    if (down < -above * size || down > below * size) continue

    const text = unescape(body!.replace(/<[^>]*>/g, ''))
    if (!text.trim()) continue
    const width = measure(text, {
      family: unescape(attribute('font-family') ?? 'serif'),
      size,
      bold: attribute('font-weight') === 'bold',
      italic: attribute('font-style') === 'italic',
    })
    const anchor = attribute('text-anchor')
    const left = anchor === 'middle' ? -width / 2 : anchor === 'end' ? -width : 0
    if (along < left - 1 || along > left + width + 1) continue
    const area = width * size
    if (!found || area < found.area) found = { area, text }
  }
  return found?.text
}
