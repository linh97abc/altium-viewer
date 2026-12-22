import { DisjointSet, type Pt, pointOnSegment, samePoint } from './geometry.ts'
import type { Sheet } from './sheet.ts'

export type NetScope = 'flat' | 'hierarchical' | 'global'

export interface NetOptions {
  scope: NetScope
  /** Ports / sheet entries may give their name to a net. */
  portsNameNets: boolean
  entriesNameNets: boolean
  powerPortsFirst: boolean
  /** Strict hierarchy: power ports reach no further than their own sheet. */
  powerPortsLocal: boolean
}

export interface NetPin {
  designator: string
  pin: string
  pinName: string
  electrical: string
  sheet: number
}

export interface NetGeometry {
  sheet: number
  wires: Pt[][]
  /** Pin tips, ports, labels: places to mark when there is no wire. */
  points: Pt[]
}

export interface Net {
  name: string
  /** Every label, power port, port and sheet entry name found on the net. */
  aliases: string[]
  /** True when Altium-style automatic naming (NetR1_1) was used. */
  auto: boolean
  pins: NetPin[]
  geometry: NetGeometry[]
}

type NameKind = 'label' | 'power' | 'port' | 'entry'

interface Group {
  pins: NetPin[]
  names: Map<string, Set<NameKind>>
  geometry: Map<number, NetGeometry>
}

const NAME_ORDER: Record<NameKind, number> = { label: 0, power: 1, entry: 2, port: 3 }

const fileKey = (path: string) =>
  path
    .split(/[\\/]/)
    .pop()!
    .replace(/\.schdoc$/i, '')
    .toUpperCase()

/** `D[0..3]` names the four nets D0..D3; anything else names itself. */
export function expandBus(name: string): string[] {
  const match = /^(.*)\[(\d+)\.\.(\d+)\](.*)$/.exec(name)
  if (!match) return [name]
  const from = Number(match[2])
  const to = Number(match[3])
  if (Math.abs(to - from) > 1024) return [name]
  const step = from <= to ? 1 : -1
  return Array.from({ length: Math.abs(to - from) + 1 }, (_, i) => `${match[1]}${from + i * step}${match[4]}`)
}

/** Altium's "Automatic" scope: sheet entries win, then ports, then labels. */
export function automaticScope(sheets: Sheet[]): NetScope {
  if (sheets.some((s) => s.symbols.some((symbol) => symbol.entries.length > 0))) return 'hierarchical'
  return sheets.some((s) => s.ports.length > 0) ? 'flat' : 'global'
}

export function buildNets(sheets: Sheet[], options: NetOptions): Net[] {
  const set = new DisjointSet()
  const named = new Map<string, number>()
  /** Nodes sharing a key are one net even without a drawn connection. */
  const join = (node: number, key: string) => {
    const existing = named.get(key)
    if (existing === undefined) named.set(key, node)
    else set.union(node, existing)
  }
  const visits: ((groupOf: (node: number) => Group) => void)[] = []
  const sheetByFile = new Map(sheets.map((sheet, index) => [fileKey(sheet.fileName), index]))

  sheets.forEach((sheet, sheetIndex) => {
    const wires = sheet.wires.filter((w) => w.length >= 2).map((points) => ({ points, node: set.add() }))
    const onWire = (p: Pt, points: Pt[]) =>
      points.some((point, i) => i > 0 && pointOnSegment(p, points[i - 1]!, point))
    const tips = new Map<string, number>()

    /** Attach something electrical at a point to the wires and tips that touch it. */
    const attach = (p: Pt, node: number) => {
      for (const wire of wires) if (onWire(p, wire.points)) set.union(node, wire.node)
      const key = `${p.x.toFixed(2)},${p.y.toFixed(2)}`
      const other = tips.get(key)
      if (other === undefined) tips.set(key, node)
      else set.union(node, other)
    }

    for (const wire of wires) {
      visits.push((groupOf) => geometryOf(groupOf(wire.node), sheetIndex).wires.push(wire.points))
      // A wire that ends on another one connects; two wires that merely cross do not.
      for (const end of [wire.points[0]!, wire.points.at(-1)!]) {
        for (const other of wires) {
          if (other !== wire && onWire(end, other.points)) set.union(wire.node, other.node)
        }
      }
    }
    for (const junction of sheet.junctions) {
      const touching = wires.filter((wire) => onWire(junction, wire.points))
      for (const wire of touching) set.union(wire.node, touching[0]!.node)
    }

    const name = (node: number, value: string, kind: NameKind, at: Pt[]) =>
      visits.push((groupOf) => {
        const group = groupOf(node)
        const kinds = group.names.get(value)
        if (kinds) kinds.add(kind)
        else group.names.set(value, new Set([kind]))
        geometryOf(group, sheetIndex).points.push(...at)
      })
    const localKey = (value: string) =>
      options.scope === 'global' ? `label:${value.toUpperCase()}` : `label:${sheetIndex}:${value.toUpperCase()}`

    const powerKey = (value: string) =>
      options.powerPortsLocal ? `power:${sheetIndex}:${value.toUpperCase()}` : `power:${value.toUpperCase()}`

    for (const component of sheet.components) {
      for (const pin of component.pins) {
        const node = set.add()
        if (pin.hiddenNet) {
          join(node, powerKey(pin.hiddenNet))
          name(node, pin.hiddenNet, 'power', [])
        } else attach(pin.tip, node)
        visits.push((groupOf) => {
          const group = groupOf(node)
          group.pins.push({
            designator: component.designator,
            pin: pin.number,
            pinName: pin.name,
            electrical: pin.electrical,
            sheet: sheetIndex,
          })
          if (!pin.hidden) geometryOf(group, sheetIndex).points.push(pin.tip)
        })
      }
    }

    for (const label of sheet.netLabels) {
      // A label on a bus names its members, which carry their own labels.
      if (!label.name || expandBus(label.name).length > 1) continue
      const node = set.add()
      attach(label.at, node)
      join(node, localKey(label.name))
      name(node, label.name, 'label', [label.at])
    }
    for (const port of sheet.powerPorts) {
      if (!port.name) continue
      const node = set.add()
      attach(port.at, node)
      join(node, powerKey(port.name))
      // A label spelled like a power net on the same sheet is that net.
      join(node, localKey(port.name))
      name(node, port.name, 'power', [port.at])
    }

    const portKey = (value: string) =>
      options.scope === 'hierarchical' ? `port:${sheetIndex}:${value.toUpperCase()}` : `port:${value.toUpperCase()}`
    for (const port of sheet.ports) {
      if (!port.name) continue
      const members = expandBus(port.name)
      if (members.length > 1) {
        // The bus itself carries no pins: tie each member's label to the port member.
        for (const member of members) {
          const node = set.add()
          join(node, localKey(member))
          join(node, portKey(member))
        }
        continue
      }
      const node = set.add()
      for (const end of port.ends) attach(end, node)
      join(node, portKey(port.name))
      name(node, port.name, 'port', port.ends)
    }
    for (const symbol of sheet.symbols) {
      const child = sheetByFile.get(fileKey(symbol.fileName))
      for (const entry of symbol.entries) {
        const members = expandBus(entry.name)
        for (const member of members) {
          const node = set.add()
          if (members.length > 1) join(node, localKey(member))
          else {
            attach(entry.at, node)
            name(node, entry.name, 'entry', [entry.at])
          }
          if (options.scope === 'hierarchical' && child !== undefined) {
            join(node, `port:${child}:${member.toUpperCase()}`)
          }
        }
      }
    }
  })

  const groups = new Map<number, Group>()
  const groupOf = (node: number) => {
    const root = set.find(node)
    let group = groups.get(root)
    if (!group) {
      group = { pins: [], names: new Map(), geometry: new Map() }
      groups.set(root, group)
    }
    return group
  }
  for (const visit of visits) visit(groupOf)

  return [...groups.values()]
    .filter((group) => group.pins.length > 0)
    .map((group) => finishNet(group, options))
    .sort((a, b) => a.name.localeCompare(b.name, 'en', { numeric: true }))
}

function geometryOf(group: Group, sheet: number): NetGeometry {
  let geometry = group.geometry.get(sheet)
  if (!geometry) {
    geometry = { sheet, wires: [], points: [] }
    group.geometry.set(sheet, geometry)
  }
  return geometry
}

function finishNet(group: Group, options: NetOptions): Net {
  const byDesignator = (a: NetPin, b: NetPin) =>
    a.designator.localeCompare(b.designator, 'en', { numeric: true }) ||
    a.pin.localeCompare(b.pin, 'en', { numeric: true })
  // A pin shared by all parts of a component is drawn once per part.
  const pins = [...new Map(group.pins.map((p) => [`${p.designator}\0${p.pin}`, p])).values()].sort(byDesignator)
  const order = (kind: NameKind) => (kind === 'power' && options.powerPortsFirst ? -1 : NAME_ORDER[kind])
  const mayName = (kind: NameKind) =>
    (kind !== 'port' || options.portsNameNets) && (kind !== 'entry' || options.entriesNameNets)
  const names = [...group.names]
    .map(([name, kinds]) => {
      const allowed = [...kinds].filter(mayName).map(order)
      return { name, rank: allowed.length ? Math.min(...allowed) : Number.POSITIVE_INFINITY }
    })
    .sort((a, b) => (a.rank === b.rank ? 0 : a.rank - b.rank) || a.name.localeCompare(b.name, 'en'))
  const usable = names.find(({ rank }) => Number.isFinite(rank))
  const first = pins[0]!
  return {
    name: usable?.name ?? `Net${first.designator}_${first.pin}`,
    aliases: names.map(({ name }) => name),
    auto: !usable,
    pins,
    geometry: [...group.geometry.values()],
  }
}
