import {
  type AltiumRecord,
  decompressAltiumEmbeddedModel,
  getAltiumPcbDocumentLayerStackEntries,
  getPcbContour,
} from 'altiumts'
import type { Pt } from './geometry.ts'
import type { PcbDocument } from './pcb.ts'
import type { PcbModel } from './pcb-model.ts'

const MM = 0.0254

export interface Body3d {
  component: number
  bottom: boolean
  /** Outline in board coordinates; the solid used when there is no STEP model. */
  outline: Pt[]
  from: number
  to: number
  color: string
  opacity: number
  /** Id for modelBytes(); absent for plain extruded bodies. */
  model?: string
  x: number
  y: number
  z: number
  /** Degrees. */
  rotation: number
  rotX: number
  rotY: number
  rotZ: number
}

/** Everything in millimetres; z = 0 is the top face of the board. */
export interface Board3d {
  thickness: number
  outline: Pt[]
  cutouts: Pt[][]
  holes: { x: number; y: number; diameter: number }[]
  pads: { x: number; y: number; width: number; height: number; rotation: number; round: boolean; top: boolean; bottom: boolean }[]
  bodies: Body3d[]
}

const toMm = (points: readonly Pt[]) => points.map((p) => ({ x: p.x * MM, y: p.y * MM }))

function mils(record: AltiumRecord, key: string): number {
  const match = /^\s*([-+\d.eE]+)\s*(mil|mm)?/.exec(record.getCaseInsensitive(key) ?? '')
  return match ? Number(match[1]) * (match[2] === 'mm' ? 1 / MM : 1) : 0
}

function color(value: number | undefined): string {
  const bgr = value ?? 0x808080
  return `#${[bgr & 255, (bgr >> 8) & 255, (bgr >> 16) & 255].map((c) => c.toString(16).padStart(2, '0')).join('')}`
}

function thicknessOf(doc: PcbDocument): number {
  let total = 0
  for (const field of doc.board?.fields ?? []) {
    // Physical stack of current files; masks are included, which is what a caliper sees.
    if (/^V9_STACK_LAYER\d+_(COPTHICK|DIELHEIGHT)$/i.test(field.key)) total += Number.parseFloat(field.value) || 0
  }
  if (!total) {
    for (const entry of getAltiumPcbDocumentLayerStackEntries(doc)) {
      total += (entry as { copperThicknessMils?: number }).copperThicknessMils ?? 0
    }
  }
  const mm = total * MM
  return mm > 0.1 && mm < 10 ? mm : 1.6
}

export function readBoard3d(doc: PcbDocument, pcb: PcbModel): Board3d {
  const bodies = 'componentBodies' in doc ? doc.componentBodies : []
  return {
    thickness: thicknessOf(doc),
    outline: toMm(doc.boardGeometry.outline?.points ?? []),
    cutouts: doc.boardGeometry.cutouts.map((cutout) => toMm(cutout.outline.points)),
    holes: doc.records
      .filter((r) => (r.recordKind === 'Pad' || r.recordKind === 'Via') && mils(r, 'HOLESIZE') > 0)
      .map((r) => ({ x: mils(r, 'X') * MM, y: mils(r, 'Y') * MM, diameter: mils(r, 'HOLESIZE') * MM })),
    pads: pcb.pads.map((pad) => ({
      x: pad.x * MM,
      y: pad.y * MM,
      width: pad.width * MM,
      height: pad.height * MM,
      rotation: pad.rotation,
      round: pad.layer === 'MULTILAYER' && Math.abs(pad.width - pad.height) < 0.5,
      top: pad.layer === 'TOP' || pad.layer === 'MULTILAYER',
      bottom: pad.layer === 'BOTTOM' || pad.layer === 'MULTILAYER',
    })),
    bodies: bodies.map((record): Body3d => {
      const component = record.getNumber('COMPONENT') ?? -1
      const id = record.getDecoded('MODELID')
      const isStep = record.getNumber('MODEL.MODELTYPE') === 1 && 'embeddedModels' in doc
      const known = isStep && id && doc.embeddedModels.some((m) => sameId(m.record.getDecoded('ID'), id))
      return {
        component: component === 0xffff ? -1 : component,
        bottom: record.getNumber('BODYPROJECTION') === 1,
        outline: toMm(getPcbContour(record).points),
        from: mils(record, 'STANDOFFHEIGHT') * MM,
        to: mils(record, 'OVERALLHEIGHT') * MM,
        color: color(record.getNumber('BODYCOLOR3D')),
        opacity: record.getNumber('BODYOPACITY3D') ?? 1,
        model: known ? id.toUpperCase() : undefined,
        x: mils(record, 'MODEL.2D.X') * MM,
        y: mils(record, 'MODEL.2D.Y') * MM,
        z: mils(record, 'MODEL.3D.DZ') * MM,
        rotation: record.getNumber('MODEL.2D.ROTATION') ?? 0,
        rotX: record.getNumber('MODEL.3D.ROTX') ?? 0,
        rotY: record.getNumber('MODEL.3D.ROTY') ?? 0,
        rotZ: record.getNumber('MODEL.3D.ROTZ') ?? 0,
      }
    }),
  }
}

const sameId = (a: string | undefined, b: string) => a?.toUpperCase() === b.toUpperCase()

/** STEP file of an embedded model. */
export async function modelBytes(doc: PcbDocument, id: string): Promise<Uint8Array> {
  const model = 'embeddedModels' in doc ? doc.embeddedModels.find((m) => sameId(m.record.getDecoded('ID'), id)) : undefined
  if (!model) throw new Error(`Không có model 3D ${id}`)
  return decompressAltiumEmbeddedModel(model.getCompressedBytes())
}
