import type { Box, Pt } from './geometry.ts'

export interface PcbComponent {
  index: number
  designator: string
  footprint: string
  side: 'top' | 'bottom' | 'unknown'
  x: number
  y: number
  rotation: number
  box?: Box
}

export interface PcbPad {
  component: number
  number: string
  net: number
  layer: string
  x: number
  y: number
  width: number
  height: number
  rotation: number
}

export interface PcbTrack {
  net: number
  layer: string
  from: Pt
  to: Pt
  width: number
}

export interface PcbLayer {
  id: string
  name: string
  copper: boolean
}

export interface PcbModel {
  fileName: string
  path: string
  /** Visible area in mils. SVG x = x - minX, SVG y = maxY - y. */
  view: Box
  board: Box
  components: PcbComponent[]
  nets: string[]
  pads: PcbPad[]
  tracks: PcbTrack[]
  vias: { net: number; x: number; y: number; size: number }[]
  layers: PcbLayer[]
}

export interface PcbRenderOptions {
  layers?: string[]
  side?: 'top' | 'bottom'
  view?: Box
  /** Draw only these nets / components, on a transparent background. */
  onlyNets?: number[]
  onlyComponents?: number[]
  /** Leave out the board and the background. */
  transparent?: boolean
}

/** Layers that explain a board at a glance; masks and mechanical layers hide the copper. */
export const defaultLayersOf = (layers: PcbLayer[]) =>
  layers.filter((l) => l.copper || /OVERLAY$|^MULTILAYER$/.test(l.id)).map((l) => l.id)
