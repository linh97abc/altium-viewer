/**
 * Check 3D placement: a placed STEP model must cover the outline and heights Altium stored for it.
 * Usage: node scripts/check-models.ts <board.PcbDoc>
 */
import { readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { basename } from 'node:path'
import { Vector3 } from 'three'
import { modelBytes, readBoard3d } from '../src/core/board3d.ts'
import { boxOf } from '../src/core/geometry.ts'
import { modelMatrix } from '../src/core/placement.ts'
import { AltiumProject } from '../src/core/project.ts'

const path = process.argv[2]!
const project = await AltiumProject.open(path, async (p) => new Uint8Array(await readFile(p)))
const pcb = await project.pcb(0)
const doc = await project.pcbDocument(0)
const board = readBoard3d(doc, pcb)
const occt = await createRequire(import.meta.url)('occt-import-js')()
const meshes = new Map<string, Float32Array[] | undefined>()
const deadline = performance.now() + 45_000
const tally: Record<string, number> = {}
const bad: string[] = []
for (const body of board.bodies) {
  const side = body.bottom ? 'bottom' : 'top'
  const count = (what: string) => {
    tally[`${side}:${what}`] = (tally[`${side}:${what}`] ?? 0) + 1
  }
  if (!body.model) {
    count('extruded')
    continue
  }
  if (!meshes.has(body.model)) {
    if (performance.now() > deadline) {
      count('not checked (time)')
      continue
    }
    const result = occt.ReadStepFile(await modelBytes(doc, body.model), { linearUnit: 'millimeter' })
    meshes.set(body.model, result.success ? result.meshes.map((m: any) => m.attributes.position.array) : undefined)
  }
  const parts = meshes.get(body.model)
  if (!parts) {
    count('unreadable')
    continue
  }
  const matrix = modelMatrix(body, board.thickness)
  const points: { x: number; y: number }[] = []
  let low = Number.POSITIVE_INFINITY
  let high = Number.NEGATIVE_INFINITY
  const v = new Vector3()
  for (const part of parts) {
    for (let i = 0; i < part.length; i += 3) {
      v.set(part[i]!, part[i + 1]!, part[i + 2]!).applyMatrix4(matrix)
      points.push({ x: v.x, y: v.y })
      const height = body.bottom ? -board.thickness - v.z : v.z
      low = Math.min(low, height)
      high = Math.max(high, height)
    }
  }
  const model = boxOf(points)!
  const outline = boxOf(body.outline)!
  const flat = Math.max(...(['minX', 'minY', 'maxX', 'maxY'] as const).map((k) => Math.abs(model[k] - outline[k])))
  const ok = flat < 0.15 && Math.abs(high - body.to) < 0.15
  count(ok ? 'match' : 'MISMATCH')
  if (!ok) {
    bad.push(
      `${pcb.components[body.component]?.designator} ${side} flat=${flat.toFixed(2)} top=${high.toFixed(2)}/${body.to.toFixed(2)} rot=${body.rotation}|${body.rotX},${body.rotY},${body.rotZ}`,
    )
  }
}
console.log(basename(path), `thickness=${board.thickness.toFixed(2)}mm`, tally)
for (const line of bad.slice(0, 12)) console.log('   ', line)
