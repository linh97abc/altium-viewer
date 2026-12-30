/** Rasterizing goes through renderPng, which runs resvg in a child process per picture. */
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js'
import { composeSvg } from '../src/core/highlight.ts'
import { renderPng } from '../src/mcp/png.ts'
import { openFixture, sheet } from './fixture.ts'

/** An A4 sheet (1150 x 760) with a text frame at the top right and a resistor at the bottom left. */
const framed = () => {
  const builder = sheet().part('R1', { 1: [200, 200] }, { Value: '10K' }).wire([200, 200], [260, 200]).label('VIN', 230, 200)
  builder.add({
    RECORD: 28,
    'Location.X': 900,
    'Location.Y': 600,
    'Corner.X': 1030,
    'Corner.Y': 620,
    Text: 'Range 0-84V',
    ClipToRect: 'T',
    WordWrap: 'T',
    UniqueID: 'FRAME',
  })
  return builder
}

/** Width and height of a PNG, from its header. */
function sizeOf(png: Buffer): [number, number] {
  assert.equal(png.toString('latin1', 1, 4), 'PNG')
  return [png.readUInt32BE(16), png.readUInt32BE(20)]
}

const crops = {
  'away from the text frame': { minX: 120, minY: 450, maxX: 540, maxY: 750 },
  'around the text frame': { minX: 750, minY: 30, maxX: 1170, maxY: 330 },
  'on an empty corner': { minX: 21, minY: 21, maxX: 41, maxY: 36 },
  'outside the sheet': { minX: 5000, minY: 5000, maxX: 5400, maxY: 5300 },
}

test('cropped sheets with a text frame render', { concurrency: 4 }, async (t) => {
  const svg = (await openFixture({ 'A.SchDoc': framed() })).sheetSvg(0)
  assert.match(svg, /clip-path="url\(#altium-text-frame-FRAME\)"/)
  assert.match(svg, /clip-path="url\(#altium-sheet-paper\)"/)
  await Promise.all(
    Object.entries(crops).map(([name, crop]) =>
      t.test(name, async () => {
        const [width, height] = sizeOf(await renderPng(composeSvg(svg, { crop, longestSide: 1568 })))
        assert.equal(width, 1568)
        assert.ok(Math.abs(height - (1568 * (crop.maxY - crop.minY)) / (crop.maxX - crop.minX)) <= 1)
      }),
    ),
  )
})

test('whole sheets keep their clips', async () => {
  const svg = (await openFixture({ 'A.SchDoc': framed() })).sheetSvg(0)
  const clips = (text: string) => text.match(/ clip-path="[^"]*"/g)
  assert.deepEqual(clips(composeSvg(svg, { longestSide: 1568 })), clips(svg))
})

/** The dash pattern of each drawn shape of one kind, in order; undefined for a solid one. */
const dashesOf = (svg: string, kind: number) =>
  [...svg.matchAll(new RegExp(`<\\w+ data-record="${kind}" [^>]*>`, 'g'))].map(
    ([shape]) => / stroke-dasharray="([^"]*)"/.exec(shape)?.[1],
  )

test('lines and rectangles keep their line style', async () => {
  const builder = sheet()
  const line = (y: number, extra: Record<string, string | number>) =>
    builder.add({ RECORD: 6, LineWidth: 1, LocationCount: 2, X1: 100, Y1: y, X2: 300, Y2: y, ...extra })
  line(100, {})
  line(120, { LineStyle: 1, LineStyleExt: 1 })
  line(140, { LineStyle: 2 })
  line(160, { LineStyleExt: 3 })
  line(180, { LineWidth: 2, LineStyle: 1 })
  line(200, { LineStyle: 0 })
  const box = { RECORD: 14, LineWidth: 1, 'Location.X': 400, 'Location.Y': 100, 'Corner.X': 500 }
  builder.add({ ...box, 'Corner.Y': 200 })
  builder.add({ ...box, 'Corner.Y': 300, LineStyleExt: 2 })
  const svg = (await openFixture({ 'A.SchDoc': builder })).sheetSvg(0)
  assert.deepEqual(dashesOf(svg, 6), [undefined, '3 1', '1 1', '3 1 1 1', '9 3', undefined])
  assert.deepEqual(dashesOf(svg, 14), [undefined, '1 1'])
})

test('a parameter without a value is not drawn as its name', async () => {
  const builder = sheet().part('R1', { 1: [200, 200] }, { Value: '10K' })
  const at = { RECORD: 41, OwnerIndex: 1, 'Location.X': 220, 'Location.Y': 220 }
  builder.add({ ...at, Name: 'Power' })
  builder.add({ ...at, Name: 'Voltage', ShowName: 'T' })
  const project = await openFixture({ 'A.SchDoc': builder })
  const svg = project.sheetSvg(0)
  assert.match(svg, />10K</)
  assert.doesNotMatch(svg, />Power</)
  assert.match(svg, />Voltage</)
  assert.equal(project.component('R1')?.parameters.Power, '')
})

test('a renderer failure is an error, not the end of the process', async () => {
  // Makes resvg 2.6.2 panic. If an upgrade renders it, find another way to abort the child.
  const panics =
    '<svg xmlns="http://www.w3.org/2000/svg" width="1568" height="1176" viewBox="21 21 20 15">' +
    '<defs><clipPath id="c"><rect width="2000" height="2000"/></clipPath></defs>' +
    '<g clip-path="url(#c)"><rect x="100" y="100" width="1500" height="1000"/></g></svg>'
  await assert.rejects(renderPng(panics), /Could not render the picture .*panicked/s)
  await assert.rejects(renderPng('not an svg'), /Could not render the picture \(exit code 1\)/)
})

test('view_schematic answers on a sheet with a text frame and the server keeps running', async () => {
  const folder = await mkdtemp(join(tmpdir(), 'altium-viewer-test-'))
  const client = new Client({ name: 'test', version: '0' })
  try {
    await writeFile(join(folder, 'Test.PrjPcb'), '[Design]\r\n[Document1]\r\nDocumentPath=A.SchDoc')
    await writeFile(join(folder, 'A.SchDoc'), framed().bytes())
    const server = fileURLToPath(new URL('../src/mcp/server.ts', import.meta.url))
    await client.connect(new StdioClientTransport({ command: process.execPath, args: [server, folder] }))
    const calls = [
      { component: 'R1' },
      { net: 'VIN' },
      { region: { x: 730, y: 450, width: 420, height: 300 } },
      { region: { x: 1, y: 740, width: 20, height: 15 } },
      { region: { x: 5000, y: 5000, width: 400, height: 300 } },
      { zoom: false },
    ]
    for (const args of calls) {
      const result = (await client.callTool({ name: 'view_schematic', arguments: args })) as CallToolResult
      assert.ok(!result.isError, `${JSON.stringify(args)}: ${JSON.stringify(result.content)}`)
      const image = result.content.find((part) => part.type === 'image')
      assert.ok(image, JSON.stringify(args))
      sizeOf(Buffer.from(image.data, 'base64'))
    }
    for (const name of ['check_schematic', 'check_hierarchy']) {
      const result = (await client.callTool({ name, arguments: {} })) as CallToolResult
      assert.ok(!result.isError, `${name}: ${JSON.stringify(result.content)}`)
    }
  } finally {
    await client.close()
    await rm(folder, { recursive: true, force: true })
  }
})
