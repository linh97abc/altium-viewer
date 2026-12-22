import type { Pt } from '../core/geometry.ts'
import type { Net } from '../core/netlist.ts'
import type { PcbModel } from '../core/pcb-model.ts'
import type { Component } from '../core/project.ts'

export type Selection = { kind: 'component'; name: string } | { kind: 'net'; name: string }

export function distanceToSegment(p: Pt, a: Pt, b: Pt): number {
  const dx = b.x - a.x
  const dy = b.y - a.y
  const length = dx * dx + dy * dy
  const t = length ? Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / length)) : 0
  return Math.hypot(p.x - a.x - t * dx, p.y - a.y - t * dy)
}

/** The net drawn at a point of a sheet (schematic coordinates). */
export function netAt(at: Pt, tolerance: number, sheet: number, nets: Net[]): Net | undefined {
  let best: { distance: number; net: Net } | undefined
  for (const net of nets) {
    for (const geometry of net.geometry) {
      if (geometry.sheet !== sheet) continue
      const consider = (distance: number) => {
        if (distance <= tolerance && (!best || distance < best.distance)) best = { distance, net }
      }
      for (const wire of geometry.wires) {
        for (let i = 1; i < wire.length; i++) consider(distanceToSegment(at, wire[i - 1]!, wire[i]!))
      }
      for (const point of geometry.points) consider(Math.hypot(at.x - point.x, at.y - point.y))
    }
  }
  return best?.net
}

/** The smallest component drawn around a point of a sheet. */
export function componentAt(at: Pt, tolerance: number, sheet: number, components: Component[]): Component | undefined {
  let found: { area: number; component: Component } | undefined
  for (const component of components) {
    for (const { sheet: on, box } of component.places) {
      if (on !== sheet) continue
      if (at.x < box.minX - tolerance || at.x > box.maxX + tolerance) continue
      if (at.y < box.minY - tolerance || at.y > box.maxY + tolerance) continue
      const area = (box.maxX - box.minX) * (box.maxY - box.minY)
      if (!found || area < found.area) found = { area, component }
    }
  }
  return found?.component
}

export function pickOnSheet(at: Pt, tolerance: number, sheet: number, nets: Net[], components: Component[]): Selection | undefined {
  const net = netAt(at, tolerance, sheet, nets)
  if (net) return { kind: 'net', name: net.name }
  const component = componentAt(at, tolerance, sheet, components)
  return component && { kind: 'component', name: component.designator }
}

/** What lies under a point of the board (mils), on the layers that are showing. */
export function pickOnPcb(at: Pt, tolerance: number, pcb: PcbModel, layers: Set<string>): Selection | undefined {
  const shown = (layer: string) => layers.has(layer) || layer === 'MULTILAYER'
  for (const track of pcb.tracks) {
    if (shown(track.layer) && distanceToSegment(at, track.from, track.to) <= Math.max(track.width / 2, tolerance / 2)) {
      return { kind: 'net', name: pcb.nets[track.net]! }
    }
  }
  for (const via of pcb.vias) {
    if (via.net >= 0 && Math.hypot(at.x - via.x, at.y - via.y) <= via.size / 2) return { kind: 'net', name: pcb.nets[via.net]! }
  }
  let found: { area: number; name: string } | undefined
  for (const { box, designator } of pcb.components) {
    if (!box || at.x < box.minX || at.x > box.maxX || at.y < box.minY || at.y > box.maxY) continue
    const area = (box.maxX - box.minX) * (box.maxY - box.minY)
    if (!found || area < found.area) found = { area, name: designator }
  }
  return found && { kind: 'component', name: found.name }
}
