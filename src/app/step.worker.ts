import occtimportjs from 'occt-import-js'
import wasmUrl from 'occt-import-js/dist/occt-import-js.wasm?url'
import { connect } from './rpc.ts'

export interface StepMesh {
  positions: Float32Array
  normals: Float32Array
  colors: Float32Array
  indices: Uint32Array
}

/** STEP colours are sRGB; vertex colours are used as linear light. */
const linear = (color: number[]) => color.map((c) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4))

const loading = occtimportjs({ locateFile: () => wasmUrl })

/** Merge every solid of a STEP file into one mesh with per-vertex colours. */
async function convert(step: Uint8Array): Promise<StepMesh> {
  const occt = await loading
  const result = occt.ReadStepFile(step, { linearUnit: 'millimeter', angularDeflection: 0.6 })
  if (!result.success) throw new Error('Could not read the STEP model')
  const vertices = result.meshes.reduce((n, m) => n + m.attributes.position.array.length, 0)
  const indexCount = result.meshes.reduce((n, m) => n + m.index.array.length, 0)
  const mesh: StepMesh = {
    positions: new Float32Array(vertices),
    normals: new Float32Array(vertices),
    colors: new Float32Array(vertices),
    indices: new Uint32Array(indexCount),
  }
  let vertex = 0
  let index = 0
  for (const part of result.meshes) {
    mesh.positions.set(part.attributes.position.array, vertex)
    if (part.attributes.normal) mesh.normals.set(part.attributes.normal.array, vertex)
    const paint = (at: number, color: number[]) => mesh.colors.set(color, vertex + at * 3)
    const base = linear(part.color ?? [0.55, 0.55, 0.57])
    for (let i = 0; i < part.attributes.position.array.length / 3; i++) paint(i, base)
    for (const face of part.brep_faces ?? []) {
      if (!face.color) continue
      const color = linear(face.color)
      for (let i = face.first * 3; i <= face.last * 3 + 2; i++) paint(part.index.array[i]!, color)
    }
    for (const i of part.index.array) mesh.indices[index++] = i + vertex / 3
    vertex += part.attributes.position.array.length
  }
  return mesh
}

connect(self as never, { convert })
