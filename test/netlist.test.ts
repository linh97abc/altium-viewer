import assert from 'node:assert/strict'
import { test } from 'node:test'
import { expandBus } from '../src/core/netlist.ts'
import { netsOf, openFixture, sheet } from './fixture.ts'

test('a wire joins the pins at its ends, and an unnamed net is named after its first pin', async () => {
  const project = await openFixture({
    'A.SchDoc': sheet().part('R2', { 1: [100, 100] }).part('R1', { 2: [200, 100] }).wire([100, 100], [200, 100]),
  })
  assert.deepEqual(netsOf(project), { NetR1_2: 'R1.2 R2.1' })
})

test('a label in the middle of a wire names it', async () => {
  const project = await openFixture({
    'A.SchDoc': sheet().part('R1', { 1: [100, 100] }).wire([100, 100], [200, 100]).label('SDA', 150, 100),
  })
  assert.deepEqual(netsOf(project), { SDA: 'R1.1' })
})

test('a wire ending on another connects; crossing wires need a junction', async () => {
  const cross = () =>
    sheet()
      .part('R1', { 1: [100, 100] })
      .part('R2', { 1: [150, 50] })
      .wire([100, 100], [200, 100])
  const tee = await openFixture({ 'A.SchDoc': cross().wire([150, 50], [150, 100]) })
  assert.deepEqual(netsOf(tee), { NetR1_1: 'R1.1 R2.1' })
  const crossing = await openFixture({ 'A.SchDoc': cross().wire([150, 50], [150, 150]) })
  assert.deepEqual(netsOf(crossing), { NetR1_1: 'R1.1', NetR2_1: 'R2.1' })
  const joined = await openFixture({ 'A.SchDoc': cross().wire([150, 50], [150, 150]).junction(150, 100) })
  assert.deepEqual(netsOf(joined), { NetR1_1: 'R1.1 R2.1' })
})

test('pins that touch are connected without a wire', async () => {
  const project = await openFixture({ 'A.SchDoc': sheet().part('R1', { 1: [100, 100] }).part('R2', { 1: [100, 100] }) })
  assert.deepEqual(netsOf(project), { NetR1_1: 'R1.1 R2.1' })
})

const twoSheets = (name: 'label' | 'port' | 'power') => {
  const one = (part: string) => sheet().part(part, { 1: [100, 100] }).wire([100, 100], [200, 100])[name]('X', 200, 100)
  return { 'A.SchDoc': one('R1'), 'B.SchDoc': one('R2') }
}

test('across sheets: power always joins, ports join when flat, labels only when global', async () => {
  assert.deepEqual(netsOf(await openFixture(twoSheets('power'))), { X: 'R1.1 R2.1' })
  const flat = await openFixture(twoSheets('port'), 'HierarchyMode=0\r\nAllowPortNetNames=1')
  assert.equal(flat.scope, 'flat')
  assert.deepEqual(netsOf(flat), { X: 'R1.1 R2.1' })
  assert.equal((await openFixture(twoSheets('label'), 'HierarchyMode=1')).nets.length, 2)
  assert.deepEqual(netsOf(await openFixture(twoSheets('label'), 'HierarchyMode=3')), { X: 'R1.1 R2.1' })
})

test('strict hierarchy keeps power ports on their sheet', async () => {
  assert.equal((await openFixture(twoSheets('power'), 'HierarchyMode=4')).nets.length, 2)
})

test('hierarchy: a sheet entry reaches only the port of its own child sheet', async () => {
  const child = (part: string) => sheet().part(part, { 1: [100, 100] }).wire([100, 100], [200, 100]).port('EN', 200, 100)
  const project = await openFixture({
    'Top.SchDoc': sheet()
      .sheetSymbol('A.SchDoc', ['EN'], 300, 300)
      .sheetSymbol('B.SchDoc', ['EN'], 300, 600)
      .part('J1', { 1: [250, 290] })
      .wire([250, 290], [300, 290]),
    'A.SchDoc': child('R1'),
    'B.SchDoc': child('R2'),
  })
  assert.equal(project.scope, 'hierarchical')
  assert.deepEqual(
    project.nets.map((net) => net.pins.map((p) => p.designator).join()).sort(),
    ['J1,R1', 'R2'],
  )
})

test('port names are used only when the project allows it, but stay searchable', async () => {
  const project = await openFixture(twoSheets('port'), 'AllowPortNetNames=0')
  assert.deepEqual(netsOf(project), { NetR1_1: 'R1.1 R2.1' })
  assert.equal(project.netsNamed('x')[0]?.name, 'NetR1_1')
})

test('bus names expand in both directions', () => {
  assert.deepEqual(expandBus('D[0..2]'), ['D0', 'D1', 'D2'])
  assert.deepEqual(expandBus('A[1..0]'), ['A1', 'A0'])
  assert.deepEqual(expandBus('RESET'), ['RESET'])
})
