import assert from 'node:assert/strict'
import { test } from 'node:test'
import { textBox } from '../src/core/checks/drafting.ts'
import { measureText } from '../src/core/checks/text-width.ts'
import { openFixture, type SheetBuilder, sheet } from './fixture.ts'

const FONT = { FontIdCount: 1, Size1: 10, FontName1: 'Times New Roman', SnapGridSize: 10 }
const page = () => sheet(FONT)

const check = async (builder: SheetBuilder) => (await openFixture({ 'A.SchDoc': builder })).checkSheet(0)
const rulesOf = (issues: { rule: string }[]) => issues.map((issue) => issue.rule)

/** `at` in sheet units, with the fraction files keep apart. */
const place = (x: number, y: number, prefix = 'Location.') => {
  const split = (key: string, value: number) => {
    const whole = Math.floor(value)
    return { [key]: whole, [`${key}_Frac`]: Math.round((value - whole) * 100_000) }
  }
  return { ...split(`${prefix}X`, x), ...split(`${prefix}Y`, y) }
}
const label = (builder: SheetBuilder, text: string, x: number, y: number, justification = 0, orientation = 0) =>
  builder.add({ RECORD: 25, ...place(x, y), Text: text, FontID: 1, Justification: justification, Orientation: orientation })
const port = (builder: SheetBuilder, x: number, y: number, orientation: number) =>
  builder.add({ RECORD: 17, ...place(x, y), Style: 2, Orientation: orientation, Text: 'P', FontID: 1 })

/** A vertical capacitor whose upper pin ends at (100, 100), with a rail through that point. */
function capacitor() {
  const builder = page()
  const owner = builder.add({ RECORD: 1, LibReference: 'CAP', ...place(100, 85), PartCount: 2, CurrentPartId: 1 })
  const owned = { OwnerIndex: owner, OwnerPartId: 1 }
  builder.add({ RECORD: 2, ...owned, PinConglomerate: 1, PinLength: 10, ...place(100, 90), Designator: '1' })
  builder.add({ RECORD: 2, ...owned, PinConglomerate: 3, PinLength: 10, ...place(100, 80), Designator: '2' })
  builder.add({ RECORD: 14, ...owned, ...place(96, 80), ...place(104, 90, 'Corner.') })
  builder.add({ RECORD: 34, OwnerIndex: owner, ...place(105, 96), Text: 'C1', Name: 'Designator', FontID: 1 })
  builder.add({ RECORD: 41, OwnerIndex: owner, ...place(105, 72), Text: '100nF', Name: 'Value', FontID: 1 })
  builder.wire([50, 100], [150, 100]).wire([100, 70], [100, 60])
  port(builder, 50, 100, 2)
  port(builder, 150, 100, 0)
  port(builder, 100, 60, 3)
  return builder
}

test('a capacitor that sits on its rail, with its designator across it', async () => {
  const issues = await check(capacitor())
  assert.deepEqual(rulesOf(issues), ['pin_tap', 'text_overlap'])
  const [tap, overlap] = issues
  assert.deepEqual([tap!.component, tap!.at], ['C1', { x: 100, y: 100 }])
  assert.match(tap!.fix!, /\(1000, 1200\) mil/)
  assert.match(overlap!.message, /^C1 designator 'C1' overlaps a wire\.$/)
  assert.match(overlap!.fix!, /^Free place, right of the body: /)
})

test('net labels belong at the free end of their wire', async () => {
  const builder = page().wire([300, 50], [400, 50]).wire([500, 50], [600, 50]).wire([500, 80], [600, 80]).wire([500, 110], [600, 110])
  port(builder, 400, 50, 0)
  for (const y of [50, 80, 110]) port(builder, 500, y, 2)
  label(builder, 'FAR', 350, 50)
  label(builder, 'HANG', 600, 50)
  // These two are fine: text that goes on like a port, and text that runs back along the wire.
  label(builder, 'CAP', 600, 80, 3)
  label(builder, 'GOOD', 600, 110, 2)
  const issues = await check(builder)
  assert.deepEqual(rulesOf(issues), ['label_not_at_end', 'label_justification'])
  assert.match(issues[0]!.fix!, /\(3000, 500\) mil, horizontal, justified bottom left/)
  assert.match(issues[1]!.fix!, /\(6000, 500\) mil, horizontal, justified bottom right/)
})

test('loose wire ends and labels are warnings', async () => {
  const builder = page().wire([800, 50], [850, 50]).wire([300, 300], [300, 400])
  port(builder, 800, 50, 2)
  label(builder, 'LOST', 700, 500)
  label(builder, 'FLAT', 300, 300)
  port(builder, 300, 400, 1)
  const issues = await check(builder)
  assert.deepEqual(
    issues.map((issue) => [issue.rule, issue.severity, issue.at]),
    [
      ['label_off_wire', 'warning', { x: 700, y: 500 }],
      ['dangling_wire', 'warning', { x: 850, y: 50 }],
      ['label_orientation', 'info', { x: 300, y: 300 }],
    ],
  )
})

test('a wire through a part', async () => {
  const builder = capacitor().wire([50, 85], [150, 85])
  port(builder, 50, 85, 2)
  port(builder, 150, 85, 0)
  const found = (await check(builder)).filter((issue) => issue.rule === 'wire_through_body')
  assert.deepEqual(found.map((issue) => issue.component), ['C1'])
})

test('a wire to a pin off the grid is slanted, a diagonal is not', async () => {
  const builder = page()
  const owner = builder.add({ RECORD: 1, LibReference: 'CONN', ...place(200, 100), PartCount: 2, CurrentPartId: 1 })
  builder.add({ RECORD: 2, OwnerIndex: owner, OwnerPartId: 1, PinConglomerate: 2, PinLength: 20, ...place(200, 100.00866), Designator: '1' })
  builder.add({ RECORD: 34, OwnerIndex: owner, ...place(210, 130), Text: 'J1', FontID: 1 })
  builder.add({ RECORD: 27, LocationCount: 2, X1: 180, Y1: 100, Y1_Frac: 866, X2: 100, Y2: 100 })
  builder.wire([300, 300], [320, 320])
  label(builder, 'A', 100, 100)
  label(builder, 'B', 300, 300)
  label(builder, 'C', 320, 320)
  const found = (await check(builder)).filter((issue) => issue.rule === 'slanted_wire')
  assert.equal(found.length, 1)
  assert.match(found[0]!.message, /pin 1 of J1/)
  // The end on the pin stays, and the other one is given unrounded.
  assert.equal(found[0]!.fix, 'Move its end from (1000, 1000) mil to (1000, 1000.0866) mil.')
})

test('pins off the grid: a moved part, a shifted drawing, a bad symbol, another grid', async () => {
  const fixOf = async (first: number, second: number, part: number) => {
    const builder = page()
    const owner = builder.add({ RECORD: 1, LibReference: 'CONN', ...place(200 + part, 100 + part), PartCount: 2, CurrentPartId: 1 })
    const pin = { RECORD: 2, OwnerIndex: owner, OwnerPartId: 1, PinConglomerate: 2, PinLength: 20 }
    builder.add({ ...pin, ...place(200 + first, 100 + first), Designator: '1' })
    builder.add({ ...pin, ...place(200 + second, 90 + second), Designator: '2' })
    return (await check(builder)).find((issue) => issue.rule === 'pin_off_grid')?.fix
  }
  assert.match((await fixOf(-0.00395, -0.00395, -0.00395))!, /move it to \(2000, 1000\) mil/)
  assert.match((await fixOf(-0.04094, -0.04094, 0))!, /shifted from its origin/)
  assert.match((await fixOf(0, -0.04094, 0))!, /different amounts/)
  assert.equal(await fixOf(0, 0, 0), undefined)
  assert.equal(await fixOf(0.315, 0.315, 0), undefined)
})

test('layout of a sheet symbol', async () => {
  const symbol = async (first: number, fileY: number) => {
    const builder = page()
    const owner = builder.add({ RECORD: 15, ...place(100, 200), XSize: 100, YSize: 80 })
    builder.add({ RECORD: 16, OwnerIndex: owner, Side: 0, DistanceFromTop: first, Name: 'A' })
    builder.add({ RECORD: 32, OwnerIndex: owner, ...place(100, 210), Text: 'U_SUB', FontID: 1 })
    builder.add({ RECORD: 33, OwnerIndex: owner, ...place(100, fileY), Text: 'Sub.SchDoc', FontID: 1 })
    return check(builder)
  }
  assert.deepEqual(await symbol(1, 200), [])
  const issues = await symbol(6, 110)
  assert.deepEqual(rulesOf(issues), ['sheet_entry_margin', 'sheet_symbol_text'])
  assert.match(issues[0]!.fix!, /up by 500 mil/)
})

test('wires may end on a harness connector and on a signal harness', async () => {
  const wires = () => {
    const builder = page().wire([300, 200], [360, 200]).wire([150, 150], [200, 150])
    label(builder, 'SIG', 360, 200, 2)
    label(builder, 'SIG2', 150, 150)
    return builder
  }
  assert.deepEqual(rulesOf(await check(wires())), ['dangling_wire', 'dangling_wire'])
  // The right edge of the connector is at x = 300.
  assert.deepEqual(await check(wires().harnessConnector('S1', ['SIG'], 250, 230).harness([200, 160], [200, 140])), [])
})

test('text boxes', () => {
  const box = (orientation: number, justification: number) => Object.values(textBox({ x: 0, y: 0 }, 100, 10, orientation, justification))
  assert.deepEqual(box(0, 0).map((v) => v + 0), [0, 0, 100, 10])
  assert.deepEqual(box(0, 2).map((v) => v + 0), [-100, 0, 0, 10])
  assert.deepEqual(box(0, 5).map((v) => v + 0), [-100, -5, 0, 5])
  assert.deepEqual(box(1, 0).map((v) => v + 0), [-10, 0, 0, 100])
})

test('text widths follow the font', () => {
  const width = (text: string, family: string, bold = false) => measureText(text, { family, size: 10, bold, italic: false }).width
  assert.ok(width('iiii', 'Arial') < width('WWWW', 'Arial') / 3)
  assert.ok(width('GND', 'Times New Roman') < width('GND', 'Times New Roman', true))
  assert.equal(width('ĐIỆN', 'Arial'), width('DIEN', 'Arial'))
})
