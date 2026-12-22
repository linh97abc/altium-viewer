import {
  type AltiumBinaryPcbDoc,
  type AltiumPcbDoc,
  type AltiumPcbSvgOptions,
  type AltiumPrjPcb,
  type AltiumRecord,
  getAltiumPcbDocumentLayerStackEntries,
  getAltiumPcbLayerAliasKey,
  getAltiumPcbLayerAliasMap,
  serializeAltiumPcbToSvg,
} from 'altiumts'
import { boxOf, growBox, type Pt } from './geometry.ts'
import {
  defaultLayersOf,
  type PcbComponent,
  type PcbLayer,
  type PcbModel,
  type PcbPad,
  type PcbRenderOptions,
  type PcbTrack,
} from './pcb-model.ts'

export type PcbDocument = AltiumBinaryPcbDoc | AltiumPcbDoc

const NONE = 0xffff

const reference = (record: AltiumRecord, key: string) => {
  const value = record.getNumber(key)
  return value === undefined || value === NONE || value < 0 ? -1 : value
}
const mils = (record: AltiumRecord, key: string) => {
  const match = /^\s*([-+\d.eE]+)\s*(mil|mm)?/.exec(record.getCaseInsensitive(key) ?? '')
  return match ? Number(match[1]) * (match[2] === 'mm' ? 1000 / 25.4 : 1) : 0
}

export function readPcb(doc: PcbDocument, path: string): PcbModel {
  const aliases = getAltiumPcbLayerAliasMap(getAltiumPcbDocumentLayerStackEntries(doc))
  const layerId = (name: string) => getAltiumPcbLayerAliasKey(name, aliases)
  const kinds = new Map<string, AltiumRecord[]>()
  const used = new Set<string>()
  for (const record of doc.records) {
    const kind = record.recordKind ?? ''
    const list = kinds.get(kind)
    if (list) list.push(record)
    else kinds.set(kind, [record])
    if (['Track', 'Arc', 'Pad', 'Fill', 'Region', 'Text', 'Polygon'].includes(kind)) {
      const layer = record.getDecoded('LAYER')
      if (layer) used.add(layerId(layer))
    }
  }
  const of = (kind: string) => kinds.get(kind) ?? []

  const boxes = new Map<number, Pt[]>()
  const extend = (component: number, points: Pt[]) => {
    if (component < 0) return
    const list = boxes.get(component)
    if (list) list.push(...points)
    else boxes.set(component, [...points])
  }

  const pads = of('Pad').map((record): PcbPad => {
    const pad = {
      component: reference(record, 'COMPONENT'),
      number: record.getDecoded('NAME') ?? '',
      net: reference(record, 'NET'),
      layer: layerId(record.getDecoded('LAYER') ?? ''),
      x: mils(record, 'X'),
      y: mils(record, 'Y'),
      width: mils(record, 'XSIZE'),
      height: mils(record, 'YSIZE'),
      rotation: record.getNumber('ROTATION') ?? 0,
    }
    const angle = (pad.rotation * Math.PI) / 180
    const halfX = (Math.abs(Math.cos(angle)) * pad.width + Math.abs(Math.sin(angle)) * pad.height) / 2
    const halfY = (Math.abs(Math.sin(angle)) * pad.width + Math.abs(Math.cos(angle)) * pad.height) / 2
    extend(pad.component, [
      { x: pad.x - halfX, y: pad.y - halfY },
      { x: pad.x + halfX, y: pad.y + halfY },
    ])
    return pad
  })
  const tracks: PcbTrack[] = []
  for (const record of of('Track')) {
    const from = { x: mils(record, 'X1'), y: mils(record, 'Y1') }
    const to = { x: mils(record, 'X2'), y: mils(record, 'Y2') }
    const layer = layerId(record.getDecoded('LAYER') ?? '')
    if (/OVERLAY$/.test(layer)) extend(reference(record, 'COMPONENT'), [from, to])
    const net = reference(record, 'NET')
    if (net >= 0) tracks.push({ net, layer, from, to, width: mils(record, 'WIDTH') })
  }

  const components = doc.components.map((record, index): PcbComponent => {
    const at = record.position ?? { x: 0, y: 0 }
    return {
      index,
      designator: record.designator ?? '',
      footprint: record.footprint ?? '',
      side: record.side,
      x: at.x,
      y: at.y,
      rotation: record.rotation,
      box: boxOf(boxes.get(index) ?? []),
    }
  })

  const outline = doc.boardGeometry.outline?.points ?? []
  const board = boxOf(outline) ??
    boxOf(pads) ?? { minX: 0, minY: 0, maxX: 1000, maxY: 1000 }
  return {
    fileName: path.split(/[\\/]/).pop()!,
    path,
    board,
    view: growBox(board, Math.max(board.maxX - board.minX, board.maxY - board.minY) * 0.04),
    components,
    nets: doc.nets.map((net) => net.getDecoded('NAME') ?? ''),
    pads,
    tracks,
    vias: of('Via').map((record) => ({
      net: reference(record, 'NET'),
      x: mils(record, 'X'),
      y: mils(record, 'Y'),
      size: mils(record, 'DIAMETER') || mils(record, 'SIZE'),
    })),
    layers: orderLayers(doc, used, layerId),
  }
}

const isCopper = (id: string) => /^(TOP|BOTTOM|MID\d+|INTERNALPLANE\d+)$/.test(id)

function orderLayers(doc: PcbDocument, used: Set<string>, layerId: (name: string) => string): PcbLayer[] {
  const names = new Map<string, string>()
  for (const entry of getAltiumPcbDocumentLayerStackEntries(doc)) {
    if (entry.name) names.set(layerId(entry.name), entry.name)
  }
  const rank = (id: string) => {
    if (id === 'TOPOVERLAY') return 0
    if (id === 'TOP') return 1
    const inner = /^(?:MID|INTERNALPLANE)(\d+)$/.exec(id)
    if (inner) return 10 + Number(inner[1])
    if (id === 'BOTTOM') return 100
    if (id === 'BOTTOMOVERLAY') return 101
    if (id === 'MULTILAYER') return 102
    if (/SOLDER|PASTE/.test(id)) return 110
    return 200
  }
  return [...used]
    .map((id) => ({ id, name: names.get(id) ?? id, copper: isCopper(id) }))
    .sort((a, b) => rank(a.id) - rank(b.id) || a.id.localeCompare(b.id, 'en', { numeric: true }))
}

export function renderPcb(
  doc: PcbDocument,
  pcb: PcbModel,
  project: AltiumPrjPcb | undefined,
  options: PcbRenderOptions = {},
): string {
  const view = options.view ?? pcb.view
  const overlay = options.transparent || options.onlyNets !== undefined || options.onlyComponents !== undefined
  const svgOptions: AltiumPcbSvgOptions = {
    project,
    layers: options.layers ?? defaultLayersOf(pcb.layers),
    currentLayer: options.side === 'bottom' ? 'BOTTOM' : 'TOP',
    viewSide: options.side ?? 'top',
    viewBox: { x: view.minX, y: view.minY, width: view.maxX - view.minX, height: view.maxY - view.minY },
    margin: 0,
    netIndices: options.onlyNets,
    componentIndices: options.onlyComponents,
    showBoardOutline: !overlay,
    ...(overlay ? { backgroundColor: 'none' } : {}),
  }
  return serializeAltiumPcbToSvg(doc, svgOptions)
}
