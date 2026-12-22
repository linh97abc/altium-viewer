import assert from 'node:assert/strict'
import { test } from 'node:test'
import { evaluateExpression, type Lookup } from '../src/core/expressions.ts'
import { composeSvg } from '../src/core/highlight.ts'
import { resolvePath } from '../src/core/project.ts'
import { openFixture, sheet } from './fixture.ts'

const values: Lookup = (name) => ({ value: '4.7K', tolerance: '1%', comment: '=Value', loop: '=Loop' })[name.toLowerCase()]

test('text expressions', () => {
  assert.equal(evaluateExpression("=Value+ ' ' + Tolerance", values), '4.7K 1%')
  assert.equal(evaluateExpression('=Comment', values), '4.7K')
  assert.equal(evaluateExpression('=Unknown', values), '=Unknown')
  assert.equal(evaluateExpression('=Loop', values), '=Loop')
  assert.equal(evaluateExpression('plain', values), 'plain')
})

test('the drawing shows evaluated text', async () => {
  const project = await openFixture({
    'A.SchDoc': sheet().part('R1', { 1: [100, 100] }, { Value: '10K', Comment: "=Value + ' ohm'" }),
  })
  const svg = project.sheetSvg(0)
  assert.match(svg, />10K ohm</)
  assert.doesNotMatch(svg, /=Value/)
})

test('parts of one component are merged and labelled', async () => {
  const project = await openFixture({
    'A.SchDoc': sheet()
      .part('U1', { 1: [100, 100] }, {}, { PartCount: 3, CurrentPartId: 1 })
      .part('U1', { 5: [300, 100] }, {}, { PartCount: 3, CurrentPartId: 2 }),
  })
  const component = project.component('u1')!
  assert.deepEqual(component.places.map((p) => p.label), ['U1A', 'U1B'])
  assert.deepEqual(component.pins.map((p) => p.number), ['1', '5'])
})

test('BOM groups equal parts and honours the variant', async () => {
  const part = { Value: '10K' }
  const project = await openFixture(
    {
      'A.SchDoc': sheet()
        .part('R10', { 1: [100, 100] }, part)
        .part('R2', { 1: [200, 100] }, part)
        .part('R3', { 1: [300, 100] }, { Value: '1K' }),
    },
    '',
    '[ProjectVariant1]\r\nDescription=Lite\r\nVariationCount=1\r\nVariation1=Designator=R10|UniqueId=\\A|Kind=1|AlternatePart=',
  )
  assert.deepEqual(project.bom().map((l) => l.designators), [['R2', 'R10'], ['R3']])
  assert.deepEqual(project.bom('lite').map((l) => l.designators), [['R2'], ['R3']])
  assert.throws(() => project.bom('nope'), /nope/)
})

test('a missing sheet is reported and the rest still opens', async () => {
  const project = await openFixture({ 'A.SchDoc': sheet().part('R1', { 1: [1, 1] }) }, '', '[Document9]\r\nDocumentPath=Gone.SchDoc')
  assert.equal(project.sheets.length, 1)
  assert.match(project.warnings.join(), /Gone\.SchDoc/)
})

test('document paths', () => {
  assert.equal(resolvePath('/a/b/P.PrjPcb', '..\\lib\\X.SchDoc'), '/a/lib/X.SchDoc')
  assert.equal(resolvePath('C:\\a\\P.PrjPcb', 'sub\\X.SchDoc'), 'C:\\a\\sub\\X.SchDoc')
  assert.equal(resolvePath('/a/P.PrjPcb', 'D:\\x\\Y.SchDoc'), 'D:\\x\\Y.SchDoc')
})

test('cropping keeps the aspect ratio and the overlay', () => {
  const svg = composeSvg('<svg width="10" height="10" viewBox="0 0 100 100"><g/></svg>', {
    crop: { minX: 10, minY: 20, maxX: 50, maxY: 30 },
    longestSide: 400,
    overlay: '<b/>',
  })
  assert.equal(svg, '<svg width="400" height="100" viewBox="10 20 40 10"><g/><b/></svg>')
})
