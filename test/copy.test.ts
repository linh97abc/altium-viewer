import assert from 'node:assert/strict'
import { test } from 'node:test'
import { componentPins, componentText, type Measure, netPins, textAt } from '../src/app/copy.ts'
import { componentAt, netAt } from '../src/app/pick.ts'
import { SHEET_MARGIN } from '../src/core/geometry.ts'
import { openFixture, sheet } from './fixture.ts'

/** Every character half as wide as the font size. */
const measure: Measure = (text, { size }) => text.length * size * 0.5
const line = (attributes: string, body: string) => `<svg><text ${attributes}>${body}</text></svg>`

test('finds text by anchor, baseline and entity', () => {
  const start = line('x="100" y="50" font-size="10" text-anchor="start" dominant-baseline="text-after-edge"', 'A&lt;B &amp; C')
  assert.equal(textAt(start, { x: 110, y: 45 }, measure), 'A<B & C')
  assert.equal(textAt(start, { x: 90, y: 45 }, measure), undefined)
  assert.equal(textAt(start, { x: 110, y: 55 }, measure), undefined)
  const end = line('x="100" y="50" font-size="10" text-anchor="end" dominant-baseline="hanging"', 'GND')
  assert.equal(textAt(end, { x: 90, y: 55 }, measure), 'GND')
  assert.equal(textAt(end, { x: 105, y: 55 }, measure), undefined)
})

test('finds rotated text along its own direction', () => {
  const up = line('x="0" y="0" font-size="10" dominant-baseline="text-after-edge" transform="translate(100 200) rotate(-90)"', '10uF 25V')
  assert.equal(textAt(up, { x: 95, y: 170 }, measure), '10uF 25V')
  assert.equal(textAt(up, { x: 130, y: 195 }, measure), undefined)
})

test('overbars are not part of the text', () => {
  const svg = line('x="0" y="10" font-size="10"', '<tspan text-decoration="overline">RST</tspan>_N')
  assert.equal(textAt(svg, { x: 5, y: 8 }, measure), 'RST_N')
})

test('copies names and pin tables from a real drawing', async () => {
  const project = await openFixture({
    'A.SchDoc': sheet()
      .part('R1', { 1: [100, 100], 2: [140, 100] }, { Value: '10K', 'Mfr Part Number': 'RC0603' })
      .wire([140, 100], [240, 100])
      .label('SDA', 200, 100),
  })
  const part = componentAt({ x: 95, y: 100 }, 1, 0, project.components)!
  assert.equal(componentText(part), 'R1 10K')
  assert.equal(part.partNumber, 'RC0603')
  assert.equal(componentPins(part), 'Chân\tTên\tNet\n1\t1\tNetR1_1\n2\t2\tSDA')
  const net = netAt({ x: 180, y: 100 }, 1, 0, project.nets)!
  assert.equal(netPins(net, () => '10K'), 'Chân\tTên\tGiá trị\nR1.2\t2\t10K')
  const at = { x: 203 + SHEET_MARGIN, y: project.sheets[0]!.height - 100 + SHEET_MARGIN - 3 }
  assert.equal(textAt(project.sheetSvg(0), at, measure), 'SDA')
})
