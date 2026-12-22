/** Text must be as large as Altium draws it, whatever fonts the machine has. */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Resvg } from '@resvg/resvg-js'
import { SHEET_MARGIN } from '../src/core/geometry.ts'
import { fontFiles, withFallbackFonts } from '../src/mcp/fonts.ts'
import { openFixture, sheet } from './fixture.ts'

const FONTS = {
  FontIdCount: 4,
  Size1: 10,
  FontName1: 'Times New Roman',
  Size2: 14,
  FontName2: 'Arial',
  Italic2: 'T',
  Size3: 14,
  FontName3: 'Courier New',
  Size4: 14,
  FontName4: 'Some Other Font',
}

/** The department cell of a real title block, moved left by 800: it runs from 105.5 to 333.9. */
const CELL_RIGHT = 333.9
const titleBlock = () => {
  const builder = sheet(FONTS)
  builder.add({
    RECORD: 4,
    'Location.X': 114,
    'Location.Y': 170,
    Justification: 3,
    FontID: 2,
    '%UTF8%Text': 'PHÒNG KỸ THUẬT ĐIỆN & ĐIỆN TỬ',
  })
  return builder
}

/** Extent of all text of a drawing, using only the fonts that ship with the app. */
function textExtent(svg: string) {
  const texts = svg.match(/<text [\s\S]*?<\/text>/g)!.join('')
  const drawing = `<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="800">${texts}</svg>`
  const box = new Resvg(withFallbackFonts(drawing), { font: { loadSystemFonts: false, fontFiles } }).getBBox()
  assert.ok(box, 'no text was drawn')
  return { left: box.x - SHEET_MARGIN, right: box.x + box.width - SHEET_MARGIN }
}

test('a long line stays inside its title block cell', async () => {
  const { left, right } = textExtent((await openFixture({ 'A.SchDoc': titleBlock() })).sheetSvg(0))
  assert.ok(right < CELL_RIGHT, `text ends at ${right}, the cell at ${CELL_RIGHT}`)
  // Altium's own preview of that sheet shows the line 210 units wide, give or take a pixel of 1.65.
  assert.ok(Math.abs(right - left - 210) < 4, `text is ${right - left} wide`)
})

test('font sizes are converted from line height to em, per font', async () => {
  const builder = sheet(FONTS)
  for (const id of [1, 2, 3, 4]) {
    builder.add({ RECORD: 4, 'Location.X': 100, 'Location.Y': 100 * id, FontID: id, Text: `T${id}` })
  }
  const svg = (await openFixture({ 'A.SchDoc': builder })).sheetSvg(0)
  const sizes = [1, 2, 3, 4].map((id) => {
    const tag = new RegExp(`<text [^>]*font-size="([\\d.]+)"[^>]*>T${id}<`).exec(svg)
    return Number(tag?.[1])
  })
  assert.deepEqual(sizes, [9.033, 12.534, 12.357, 12.534])
})

test('Arial and Times New Roman are drawn with the bundled fonts', () => {
  const width = (family: string) => {
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="400" height="50"><text x="5" y="30" font-size="10" font-family="${family}">PC15-OSC32 OUT</text></svg>`
    return new Resvg(withFallbackFonts(svg), { font: { loadSystemFonts: false, fontFiles } }).getBBox()!.width
  }
  assert.equal(width('Arial'), width('Liberation Sans'))
  assert.equal(width('Times New Roman'), width('Liberation Serif'))
  assert.notEqual(width('Arial'), width('Times New Roman'))
})

test('fallbacks are named after the font they replace, other families are left alone', () => {
  assert.equal(withFallbackFonts('<text font-family="Arial">'), '<text font-family="Arial, Liberation Sans">')
  assert.equal(
    withFallbackFonts('<text font-family="Arial, sans-serif">'),
    '<text font-family="Arial, Liberation Sans, sans-serif">',
  )
  assert.equal(
    withFallbackFonts('<text font-family="Times New Roman">'),
    '<text font-family="Times New Roman, Liberation Serif">',
  )
  for (const other of ['Arial Narrow', 'Courier New']) {
    const text = `<text font-family="${other}">`
    assert.equal(withFallbackFonts(text), text)
  }
})
