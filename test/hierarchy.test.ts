import assert from 'node:assert/strict'
import { test } from 'node:test'
import { similarity } from '../src/core/checks/similar.ts'
import { openFixture, type SheetBuilder, sheet } from './fixture.ts'

type EntryFields = { io?: number; harness?: string; wired?: boolean }

/** A sheet symbol at (x, 300) with its entries on the left, each with a piece of wire. */
function symbol(builder: SheetBuilder, name: string, file: string, entries: Record<string, EntryFields>, x = 100, extra = {}) {
  const owner = builder.add({ RECORD: 15, 'Location.X': x, 'Location.Y': 300, XSize: 100, YSize: 100, ...extra })
  Object.entries(entries).forEach(([entry, { io = 0, harness = '', wired = true }], i) => {
    builder.add({ RECORD: 16, OwnerIndex: owner, Side: 0, DistanceFromTop: i + 1, Name: entry, IOType: io, HarnessType: harness })
    if (wired) builder.wire([x - 50, 290 - 10 * i], [x, 290 - 10 * i])
  })
  builder.add({ RECORD: 32, OwnerIndex: owner, Text: name })
  builder.add({ RECORD: 33, OwnerIndex: owner, Text: file })
  return builder
}
const top = (entries: Record<string, EntryFields>, file = 'Child') => symbol(sheet(), 'U1', file, entries)

let nextPort = 0
const port = (builder: SheetBuilder, name: string, { io = 0, harness = '' }: EntryFields = {}) => {
  builder.add({ RECORD: 18, 'Location.X': 500, 'Location.Y': 10 * nextPort++, Width: 50, Name: name, IOType: io, HarnessType: harness })
  return builder
}
const child = (...names: string[]) => names.reduce((builder, name) => port(builder, name), sheet())

const check = async (sheets: Record<string, SheetBuilder>, onDisk = {}) =>
  (await openFixture(sheets, 'HierarchyMode=0', '', onDisk)).checkHierarchy()
const found = async (sheets: Record<string, SheetBuilder>, onDisk = {}) =>
  (await check(sheets, onDisk)).map((issue) => `${issue.severity} ${issue.rule}`)

test('entries that match their ports, also through Repeat(), are fine', async () => {
  const child = port(port(sheet(), 'A', { io: 2 }), 'B')
  assert.deepEqual(await found({ 'Top.SchDoc': top({ A: { io: 2 }, 'Repeat(B)': {} }), 'Child.SchDoc': child }), [])
})

test('an entry and a port with different names are paired', async () => {
  const [bySeparator] = await check({ 'Top.SchDoc': top({ SPI_CLK: {} }), 'Child.SchDoc': child('SPI-CLK') })
  assert.deepEqual([bySeparator!.severity, bySeparator!.rule, bySeparator!.sheet], ['error', 'probable_pair', 0])
  assert.match(bySeparator!.fix!, /^Rename port SPI-CLK on Child to SPI_CLK/)
  assert.deepEqual(bySeparator!.at, { x: 100, y: 290 })
  // Alike is only a guess.
  assert.deepEqual(await found({ 'Top.SchDoc': top({ SPI_CLOCK: {} }), 'Child.SchDoc': child('SPI_CLK') }), ['warning probable_pair'])
  // Renaming the port of a sheet that is used twice would break the other symbol.
  const twice = symbol(top({ SPI_CLK: {} }), 'U2', 'Child', { SPI_CLK: {} }, 400)
  const issues = await check({ 'Top.SchDoc': twice, 'Child.SchDoc': child('SPI-CLK') })
  assert.deepEqual(issues.map((issue) => /^Rename entry/.test(issue.fix!)), [true, true])
})

test('names without a counterpart are reported on both sides', async () => {
  assert.deepEqual(await found({ 'Top.SchDoc': top({ 29: {} }), 'Child.SchDoc': child('PD_A') }), [
    'warning entry_without_port',
    'warning port_without_entry',
  ])
})

test('a port that only another symbol of the sheet links', async () => {
  const both = symbol(top({ OUT: {} }), 'U2', 'Child', {}, 400)
  const [issue, ...rest] = await check({ 'Top.SchDoc': both, 'Child.SchDoc': child('OUT') })
  assert.deepEqual(rest, [])
  assert.equal(issue!.rule, 'port_without_entry')
  assert.match(issue!.message, /symbol U2\. Another sheet symbol/)
})

test('I/O types and spelling', async () => {
  const ports = port(port(child('en'), 'A', { io: 2 }), 'B', { io: 2 })
  assert.deepEqual(await found({ 'Top.SchDoc': top({ A: { io: 1 }, B: {}, EN: {} }), 'Child.SchDoc': ports }), [
    'warning io_mismatch',
    'warning io_unspecified',
    'warning name_case',
  ])
})

test('an entry without a wire, unless a No ERC marker is on it', async () => {
  const loose = () => top({ A: { wired: false } })
  assert.deepEqual(await found({ 'Top.SchDoc': loose(), 'Child.SchDoc': child('A') }), ['warning entry_unwired'])
  const marked = (extra = {}) => {
    const builder = loose()
    builder.add({ RECORD: 22, 'Location.X': 100, 'Location.Y': 290, ...extra })
    return builder
  }
  assert.deepEqual(await found({ 'Top.SchDoc': marked(), 'Child.SchDoc': child('A') }), [])
  assert.deepEqual(await found({ 'Top.SchDoc': marked({ IsActive: 'F' }), 'Child.SchDoc': child('A') }), ['warning entry_unwired'])
})

test('an entry named like a power port', async () => {
  const power = sheet().power('VCC_CORE', 10, 10)
  assert.deepEqual(await found({ 'Top.SchDoc': top({ VCC_CORE: {} }), 'Child.SchDoc': power }), ['info entry_matches_power_port'])
})

test('child sheets: missing, outside the project, in a folder, ambiguous', async () => {
  assert.deepEqual(await found({ 'Top.SchDoc': top({}, 'Gone') }), ['error child_sheet_missing'])
  assert.deepEqual(await found({ 'Top.SchDoc': top({}, '') }), ['error sheet_symbol_without_file'])
  assert.deepEqual(await found({ 'Top.SchDoc': top({ A: {} }) }, { 'Child.SchDoc': child('A') }), ['warning child_not_in_project'])
  // Paths are written with backslashes, on every system.
  assert.deepEqual(await found({ 'Top.SchDoc': top({ A: {} }, 'Sub\\Child.SchDoc'), 'Sub\\Child.SchDoc': child('A') }), [])
  const folders = { 'A\\Top.SchDoc': top({ X: {} }), 'A\\Child.SchDoc': child('X'), 'B\\Child.SchDoc': child('Y') }
  const issues = await check({ ...folders, 'Root.SchDoc': top({ X: {} }) })
  assert.deepEqual(
    issues.filter((issue) => issue.severity !== 'info').map((issue) => [issue.rule, issue.sheet]),
    [['child_sheet_ambiguous', 3]],
  )
})

test('managed sheets are found by their revision', async () => {
  const managed = (revision: string) => ({ SymbolType: 'Design Item', DesignItemId: `SCH-${revision}`, RevisionGuid: revision })
  const both = symbol(symbol(sheet(), 'Q1', 'Osc.SchDoc', { CLK: {} }, 100, managed('G1')), 'Q2', 'Osc.SchDoc', { CLK_OUT: {} }, 400, managed('G2'))
  const copies = { 'Managed\\Sheets\\G1\\Osc.SchDoc': child('CLK'), 'Managed\\Sheets\\G2\\Osc.SchDoc': child('CLK_OUT') }
  assert.deepEqual(await found({ 'Top.SchDoc': both }, copies), [])
  assert.deepEqual(await found({ 'Top.SchDoc': both }), ['info device_sheet_not_local', 'info device_sheet_not_local'])
})

test('harness types', async () => {
  const upper = top({ 2: { harness: 'S15' }, 5: { harness: 'S9' } }).harnessConnector('S15', ['TX', 'RX'], 0, 150).harnessConnector('S9', ['X'], 0, 700)
  const lower = port(port(sheet(), 'S15', { harness: 'S15' }), '5', { harness: 'S2' })
  const issues = await check({ 'Top.SchDoc': upper, 'Child.SchDoc': lower })
  assert.deepEqual(issues.map((issue) => issue.rule), ['harness_type_mismatch', 'harness_type_undefined', 'probable_pair'])
  assert.match(issues[2]!.message, /both have harness type "S15"/)
})

test('one harness type with two definitions', async () => {
  const [conflict] = await check({
    'A.SchDoc': sheet().harnessConnector('S4', ['SCK', 'MOSI', 'CS'], 100, 300),
    'B.SchDoc': sheet().harnessConnector('S4', ['MOSI', 'SCK', 'MISO'], 100, 300),
  })
  assert.equal(conflict!.message, 'Harness type "S4" has different entries on A (only there: CS) and B (only there: MISO).')
  const order = { 'A.SchDoc': sheet().harnessConnector('S4', ['A', 'B'], 100, 300), 'B.SchDoc': sheet().harnessConnector('S4', ['B', 'A'], 100, 300) }
  assert.deepEqual(await found(order), ['info harness_order'])
})

test('signal harnesses', async () => {
  // The connector attaches at (100, 250).
  const connected = () => sheet().harnessConnector('S1', ['A'], 100, 300).harness([60, 250], [80, 250]).harness([80, 250], [100, 250])
  assert.deepEqual(await found({ 'A.SchDoc': connected() }), [])
  assert.deepEqual(await found({ 'A.SchDoc': connected().harness([600, 600], [700, 600]) }), ['error signal_harness_untyped'])
  assert.deepEqual(await found({ 'A.SchDoc': connected().harnessConnector('S2', ['B'], 60, 300) }), ['error signal_harness_type_conflict'])
})

test('similarity is that of difflib', () => {
  assert.equal(similarity('SPI_CLK', 'SPI_CLOCK'), 0.875)
  assert.equal(similarity('abcd', 'bcde'), 0.75)
  assert.equal(similarity('PD_A', '29'), 0)
})
