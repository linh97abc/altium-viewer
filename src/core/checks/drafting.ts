/** Finds what makes a sheet hard to read, or a connection easy to miss. Ported from altium-mcp, see issue.ts. */
import { type AltiumRecord, type AltiumSchDoc, getSchematicRecordPoints } from 'altiumts'
import { type Box, boxOf, DisjointSet, growBox, type Pt, unionBox } from '../geometry.ts'
import { coordinate, cornerPoints, directionOf, entryOffset, location, type Sheet, text } from '../sheet.ts'
import { DRAFTING_RULES, type DraftingRule, type Issue } from './issue.ts'
import { type Font, type MeasureText, measureText } from './text-width.ts'

// All lengths are in sheet units of 10 mil.
/** How far things may overlap before it counts (rounding, line width). */
const TOLERANCE = 0.2
/** A wire this far (1 um) out of level is reported. Smaller offsets are common and harmless. */
const SLANT_MIN = 1 / 254
/** Pins up to 1 mil off the grid are a mistake; a symbol drawn for another grid is off by more. */
const PIN_OFF_MAX = 0.1
const TEXT_SHRINK = 0.8
/** Text may not even touch a wire or pin: it would read as part of that net. */
const WIRE_CLEARANCE = 0.3
/** A net label may start this many grids in from the free end of its wire. */
const LABEL_INSET = 2.5

type Segment = [Pt, Pt]
type Kind = 'designator' | 'parameter' | 'net label' | 'port text' | 'note' | 'sheet designator' | 'sheet file name'

interface Pin {
  part: Part
  name: string
  tip: Pt
  base: Pt
  direction: Pt
}

interface Text {
  kind: Kind
  name: string
  text: string
  part?: Part
  at: Pt
  width: number
  height: number
  orientation: number
  justification: number
  box: Box
}

interface Part {
  designator: string
  at: Pt
  body?: Box
  pins: Pin[]
  texts: Text[]
}

interface SymbolLayout {
  box: Box
  name?: Text
  file?: Text
  /** Distances from the top edge of the entries on the left and right. */
  offsets: number[]
}

type Obstacle = { name: string } & ({ line: Segment } | { box: Box; isText: boolean })

const near = (a: Pt, b: Pt, tolerance = TOLERANCE) => Math.abs(a.x - b.x) <= tolerance && Math.abs(a.y - b.y) <= tolerance
const distance = (a: Pt, b: Pt) => Math.hypot(a.x - b.x, a.y - b.y)
const middle = (a: Pt, b: Pt): Pt => ({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 })
const contains = (box: Box, p: Pt) =>
  p.x >= box.minX - TOLERANCE && p.x <= box.maxX + TOLERANCE && p.y >= box.minY - TOLERANCE && p.y <= box.maxY + TOLERANCE
const overlaps = (a: Box, b: Box) => a.minX < b.maxX && b.minX < a.maxX && a.minY < b.maxY && b.minY < a.maxY
const segmentsOf = (points: Pt[]): Segment[] => points.slice(1).map((p, i) => [points[i]!, p])
const byCode = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0)

function onSegment(p: Pt, [a, b]: Segment, tolerance = TOLERANCE): boolean {
  if (p.x < Math.min(a.x, b.x) - tolerance || p.x > Math.max(a.x, b.x) + tolerance) return false
  if (p.y < Math.min(a.y, b.y) - tolerance || p.y > Math.max(a.y, b.y) + tolerance) return false
  const length = distance(a, b)
  if (!length) return near(p, a, tolerance)
  return Math.abs((p.x - a.x) * (b.y - a.y) - (p.y - a.y) * (b.x - a.x)) / length <= tolerance
}

/** Does the line run through the inside of the box? (Liang-Barsky) */
function crosses(box: Box, [a, b]: Segment): boolean {
  let from = 0
  let to = 1
  const dx = b.x - a.x
  const dy = b.y - a.y
  for (const [p, q] of [
    [-dx, a.x - box.minX],
    [dx, box.maxX - a.x],
    [-dy, a.y - box.minY],
    [dy, box.maxY - a.y],
  ] as const) {
    if (p === 0) {
      if (q <= 0) return false
      continue
    }
    if (p < 0) from = Math.max(from, q / p)
    else to = Math.min(to, q / p)
    if (from >= to) return false
  }
  return to - from > 1e-9
}

/** Justification runs from bottom left (0) over bottom right (2) to top right (8); text turns around its anchor. */
export function textBox(at: Pt, width: number, height: number, orientation: number, justification: number): Box {
  const left = (-width * (justification % 3)) / 2
  const low = (-height * Math.floor(justification / 3)) / 2
  const right = left + width
  const high = low + height
  switch (orientation & 3) {
    case 1:
      return { minX: at.x - high, minY: at.y + left, maxX: at.x - low, maxY: at.y + right }
    case 2:
      return { minX: at.x - right, minY: at.y - high, maxX: at.x - left, maxY: at.y - low }
    case 3:
      return { minX: at.x + low, minY: at.y - right, maxX: at.x + high, maxY: at.y - left }
    default:
      return { minX: at.x + left, minY: at.y + low, maxX: at.x + right, maxY: at.y + high }
  }
}

function bodyPoints(record: AltiumRecord): Pt[] {
  switch (record.recordKind) {
    case '5':
    case '6':
    case '7':
      return getSchematicRecordPoints(record)
    case '10':
    case '13':
    case '14':
      return cornerPoints(record)
    case '8':
    case '11':
    case '12': {
      const { x, y } = location(record)
      const rx = coordinate(record, 'RADIUS')
      const ry = coordinate(record, 'SECONDARYRADIUS') || rx
      if (record.recordKind !== '12') {
        return [
          { x: x - rx, y: y - ry },
          { x: x + rx, y: y + ry },
        ]
      }
      const start = record.getNumber('STARTANGLE') ?? 0
      let end = record.getNumber('ENDANGLE') || 360
      if (end <= start) end += 360
      const angles = [start, end]
      for (let a = (Math.floor(start / 90) + 1) * 90; a <= end; a += 90) angles.push(a)
      return angles.map((a) => ({ x: x + rx * Math.cos((a * Math.PI) / 180), y: y + rx * Math.sin((a * Math.PI) / 180) }))
    }
    default:
      return []
  }
}

const number = (record: AltiumRecord, key: string) => record.getNumber(key) ?? 0

class Drawing {
  readonly metric: boolean
  readonly grid: number
  readonly parts: Part[] = []
  readonly pins: Pin[] = []
  readonly texts: Text[] = []
  readonly labels: Text[] = []
  readonly wires: Pt[][]
  readonly buses: Pt[][]
  /** Points where a wire may end. */
  readonly ends: Pt[] = []
  /** Outlines a wire may end on. */
  readonly edges: Box[] = []
  readonly glyphs: { name: string; box: Box }[] = []
  readonly symbols: SymbolLayout[] = []
  private readonly fonts = new Map<number, Font>()
  private readonly measure: MeasureText

  constructor(doc: AltiumSchDoc, sheet: Sheet, measure: MeasureText) {
    this.measure = measure
    const settings = doc.records.find((r) => r.recordKind === '31')
    for (let id = 1; settings && id <= number(settings, 'FONTIDCOUNT'); id++) {
      this.fonts.set(id, {
        family: text(settings, `FONTNAME${id}`) || 'Times New Roman',
        size: number(settings, `SIZE${id}`) || 10,
        bold: settings.getBoolean(`BOLD${id}`) === true,
        italic: settings.getBoolean(`ITALIC${id}`) === true,
      })
    }
    const grid = (settings && coordinate(settings, 'SNAPGRIDSIZE')) || 10
    // A metric grid (1 mm = 3.937 units) is not a whole number of units. It is stored rounded, which
    // alone would put objects far from the origin off the grid.
    this.metric = Math.abs(grid - Math.round(grid)) > 0.01
    this.grid = this.metric ? Math.round(grid * 254) / 1000 / 0.254 : grid
    this.wires = sheet.wires
    this.buses = [...sheet.buses, ...sheet.harness.lines]

    for (const record of doc.records) {
      const kind = record.recordKind
      if (kind === '1') this.readPart(doc, record)
      else if (kind === '15') this.readSymbol(doc, record)
      else if (kind === '22') this.ends.push(location(record))
      else if (kind === '37') this.ends.push(...cornerPoints(record))
      else if (kind === '25') {
        const label = this.readText(record, 'net label')
        this.labels.push(label)
        this.texts.push(label)
      } else if (kind === '17') this.readPowerPort(record)
      else if (kind === '18') this.readPort(record)
      else if (kind === '4' && !doc.getParent(record) && record.getBoolean('ISHIDDEN') !== true) {
        const note = this.readText(record, 'note')
        if (note.text) this.texts.push(note)
      }
    }
    for (const { box } of sheet.harness.connectors) {
      this.glyphs.push({ name: 'harness connector', box })
      this.edges.push(box)
    }
  }

  readonly segments = (): { wire: number; line: Segment }[] =>
    this.wires.flatMap((points, wire) => segmentsOf(points).map((line) => ({ wire, line })))

  private readText(record: AltiumRecord, kind: Kind, part?: Part): Text {
    const value = text(record, 'TEXT')
    const at = location(record)
    const orientation = number(record, 'ORIENTATION')
    const justification = number(record, 'JUSTIFICATION')
    const size = this.sizeOf(value, record)
    const name = kind === 'designator' ? 'designator' : text(record, 'NAME')
    return { kind, name, text: value, part, at, ...size, orientation, justification, box: textBox(at, size.width, size.height, orientation, justification) }
  }

  private sizeOf(value: string, record: AltiumRecord) {
    const font = this.fonts.get(record.getNumber('FONTID') ?? 1)
    return this.measure(value, font ?? { family: 'Times New Roman', size: 10, bold: false, italic: false })
  }

  private readPart(doc: AltiumSchDoc, record: AltiumRecord) {
    const part: Part = { designator: '?', at: location(record), pins: [], texts: [] }
    const shownPart = record.getNumber('CURRENTPARTID') || 1
    const mode = number(record, 'DISPLAYMODE')
    const bodies: Box[] = []
    for (const child of doc.getOwnedRecords(record)) {
      const kind = child.recordKind
      if (kind === '34' || kind === '41') {
        if (kind === '34') part.designator = text(child, 'TEXT') || '?'
        const placed = child.getCaseInsensitive('LOCATION.X') !== undefined || child.getCaseInsensitive('LOCATION.Y') !== undefined
        const value = text(child, 'TEXT')
        if (!placed || !value || value.startsWith('=') || child.getBoolean('ISHIDDEN') === true) continue
        part.texts.push(this.readText(child, kind === '34' ? 'designator' : 'parameter', part))
        continue
      }
      const owner = child.getNumber('OWNERPARTID') ?? -1
      if (owner > 0 && owner !== shownPart) continue
      if (number(child, 'OWNERPARTDISPLAYMODE') !== mode) continue
      if (kind === '2') {
        const flags = number(child, 'PINCONGLOMERATE')
        if (flags & 4) continue
        const base = location(child)
        const direction = directionOf(flags)
        const length = coordinate(child, 'PINLENGTH')
        const tip = { x: base.x + direction.x * length, y: base.y + direction.y * length }
        part.pins.push({ part, name: text(child, 'DESIGNATOR') || text(child, 'NAME'), base, tip, direction })
      } else {
        const box = boxOf(bodyPoints(child))
        if (box) bodies.push(box)
      }
    }
    part.body = unionBox(bodies) ?? boxOf(part.pins.map((pin) => pin.base))
    this.parts.push(part)
    this.pins.push(...part.pins)
    this.texts.push(...part.texts)
  }

  private readSymbol(doc: AltiumSchDoc, record: AltiumRecord) {
    const { x, y } = location(record)
    const box = { minX: x, minY: y - coordinate(record, 'YSIZE'), maxX: x + coordinate(record, 'XSIZE'), maxY: y }
    const symbol: SymbolLayout = { box, offsets: [] }
    this.glyphs.push({ name: 'sheet symbol', box })
    this.edges.push(box)
    this.symbols.push(symbol)
    for (const child of doc.getOwnedRecords(record)) {
      const kind = child.recordKind
      if (kind === '16' && number(child, 'SIDE') < 2) symbol.offsets.push(entryOffset(child))
      if (kind !== '32' && kind !== '33') continue
      const found = this.readText(child, kind === '32' ? 'sheet designator' : 'sheet file name')
      if (kind === '32') symbol.name = found
      else symbol.file = found
      if (found.text && child.getBoolean('ISHIDDEN') !== true) this.texts.push(found)
    }
  }

  private readPowerPort(record: AltiumRecord) {
    const name = text(record, 'TEXT')
    const at = location(record)
    const { x: dx, y: dy } = directionOf(number(record, 'ORIENTATION'))
    this.ends.push(at)
    // Ground symbols are larger than bars and arrows; connectors keep their text further away.
    const ground = [4, 5, 6].includes(number(record, 'STYLE'))
    const [length, gap] = record.getBoolean('ISCROSSSHEETCONNECTOR') ? [10, 12] : ground ? [20, 21] : [10, 9]
    const glyph = boxOf([at, { x: at.x + dx * length, y: at.y + dy * length }])!
    const half = 6
    if (dx) this.glyphs.push({ name: `port ${name}`, box: { ...glyph, minY: glyph.minY - half, maxY: glyph.maxY + half } })
    else this.glyphs.push({ name: `port ${name}`, box: { ...glyph, minX: glyph.minX - half, maxX: glyph.maxX + half } })
    if (!name || record.getBoolean('SHOWNETNAME') !== true) return
    const { width, height } = this.sizeOf(name, record)
    // The text is centred above, below or beside the symbol.
    const anchor = { x: at.x + dx * gap, y: at.y + dy * gap }
    const justification = dx > 0 ? 3 : dx < 0 ? 5 : dy > 0 ? 1 : 7
    const box = textBox(anchor, width, height, 0, justification)
    this.texts.push({ kind: 'port text', name: '', text: name, at, width, height, orientation: 0, justification, box })
  }

  private readPort(record: AltiumRecord) {
    const start = location(record)
    const width = coordinate(record, 'WIDTH') || 50
    const half = (coordinate(record, 'HEIGHT') || 10) / 2
    const vertical = number(record, 'STYLE') >= 4
    const end = vertical ? { x: start.x, y: start.y + width } : { x: start.x + width, y: start.y }
    this.ends.push(start, end)
    const box = vertical
      ? { minX: start.x - half, minY: start.y, maxX: start.x + half, maxY: end.y }
      : { minX: start.x, minY: start.y - half, maxX: end.x, maxY: start.y + half }
    this.glyphs.push({ name: `port ${text(record, 'NAME')}`, box })
  }
}

const nameOf = (t: Text) => (t.part ? `${t.part.designator} ${t.name.toLowerCase()} '${t.text}'` : `${t.kind} '${t.text}'`)
const JUSTIFIED = ['bottom left', 'bottom center', 'bottom right', 'middle left', 'center', 'middle right', 'top left', 'top center', 'top right']

class Checker {
  readonly issues: Issue[] = []
  private readonly d: Drawing
  private readonly sheet: number
  private readonly segments: { wire: number; line: Segment }[]
  private readonly runs = new DisjointSet()
  /** Wire ends that touch nothing; `back` points from there along the wire. */
  private readonly freeEnds: { at: Pt; wire: number; back: Pt }[] = []
  private readonly labelledEnds = new Set<string>()

  constructor(drawing: Drawing, sheet: number) {
    this.d = drawing
    this.sheet = sheet
    this.segments = drawing.segments()
    this.joinWires()
    this.findFreeEnds()
  }

  run(): Issue[] {
    this.checkLabels()
    this.checkFreeEnds()
    this.checkGrid()
    this.checkSlanted()
    this.checkPinTaps()
    this.checkBodies()
    this.checkTexts()
    this.checkSheetSymbols()
    const order = Object.keys(DRAFTING_RULES)
    return this.issues.sort(
      (a, b) => order.indexOf(a.rule) - order.indexOf(b.rule) || b.at!.y - a.at!.y || a.at!.x - b.at!.x,
    )
  }

  private add(rule: DraftingRule, at: Pt, message: string, fix?: string, part?: Part): Issue {
    const severity = rule === 'label_off_wire' || rule === 'dangling_wire' ? 'warning' : 'info'
    const rounded = { x: Number(at.x.toFixed(3)), y: Number(at.y.toFixed(3)) }
    const issue: Issue = { rule, severity, message, fix, sheet: this.sheet, at: rounded, component: part?.designator }
    this.issues.push(issue)
    return issue
  }

  private number(value: number, digits = this.d.metric ? 2 : 1) {
    return String(Number((value * (this.d.metric ? 0.254 : 10)).toFixed(digits)))
  }
  private get unit() {
    return this.d.metric ? 'mm' : 'mil'
  }
  private length = (value: number) => `${this.number(value)} ${this.unit}`
  /** A position as Altium shows it. */
  private point = (p: Pt) => `(${this.number(p.x)}, ${this.number(p.y)}) ${this.unit}`
  /** Unrounded: a rounded one would bring back the offset it is meant to correct. */
  private exact = (p: Pt) => `(${this.number(p.x, 6)}, ${this.number(p.y, 6)}) ${this.unit}`
  private offset = (value: number) => (this.d.metric ? `${(value * 254).toFixed(1)} um` : `${(value * 10).toFixed(3)} mil`)
  private toGrid = (value: number) => value - Math.round(value / this.d.grid) * this.d.grid
  private offGrid = (p: Pt) => Math.max(Math.abs(this.toGrid(p.x)), Math.abs(this.toGrid(p.y)))

  /** Wires that meet end to end or in a T are one run. */
  private joinWires() {
    for (const _ of this.d.wires) this.runs.add()
    this.d.wires.forEach((points, wire) => {
      for (const p of points) {
        for (const other of this.segments) if (other.wire !== wire && onSegment(p, other.line)) this.runs.union(wire, other.wire)
      }
    })
  }

  private findFreeEnds() {
    const { pins, ends, buses, edges } = this.d
    this.d.wires.forEach((points, wire) => {
      if (points.length < 2) return
      for (const way of [points, points.toReversed()]) {
        const at = way[0]!
        if (pins.some((pin) => near(at, pin.tip)) || ends.some((end) => near(at, end))) continue
        if (this.segments.some((other) => other.wire !== wire && onSegment(at, other.line))) continue
        if (buses.some((bus) => segmentsOf(bus).some((line) => onSegment(at, line)))) continue
        if (edges.some((box) => contains(box, at))) continue
        // On a metric grid wires can end in segments of a fraction of a mil.
        const next = way.slice(1).find((p) => !near(p, at)) ?? way[1]!
        const length = distance(next, at) || 1
        this.freeEnds.push({ at, wire, back: { x: (next.x - at.x) / length, y: (next.y - at.y) / length } })
      }
    })
  }

  private checkLabels() {
    const { grid } = this.d
    for (const label of this.d.labels) {
      const on = this.segments.filter(({ line }) => onSegment(label.at, line))
      if (!on.length) {
        if (!this.d.pins.some((pin) => near(label.at, pin.tip))) {
          this.add('label_off_wire', label.at, `Net label ${label.text} does not touch a wire or pin, so it names nothing.`)
        }
        continue
      }
      const [a, b] = on[0]!.line
      const horizontal = Math.abs(a.y - b.y) <= TOLERANCE
      const vertical = !horizontal && Math.abs(a.x - b.x) <= TOLERANCE
      const upright = label.orientation % 2 === 1
      if ((horizontal && upright) || (vertical && !upright)) {
        const [is, should] = upright ? ['vertical', 'horizontal'] : ['horizontal', 'vertical']
        this.add('label_orientation', label.at, `Net label ${label.text} is ${is} on a ${should} wire.`, `Make it ${should}.`)
      }

      const runs = new Set(on.map(({ wire }) => this.runs.find(wire)))
      const end = this.freeEnds
        .filter(({ wire }) => runs.has(this.runs.find(wire)))
        .reduce<(typeof this.freeEnds)[number] | undefined>(
          (best, e) => (best && distance(best.at, label.at) <= distance(e.at, label.at) ? best : e),
          undefined,
        )
      if (!end) continue
      this.labelledEnds.add(this.keyOf(end.at))
      // Where the text starts and stops along the wire, counted from the free end.
      const { at, back } = end
      const alongX = Math.abs(back.x) >= Math.abs(back.y)
      const forward = (alongX ? back.x : back.y) > 0
      const [low, high] = alongX ? [label.box.minX - at.x, label.box.maxX - at.x] : [label.box.minY - at.y, label.box.maxY - at.y]
      const start = forward ? low : -high
      const stop = forward ? high : -low
      const gap = alongX ? Math.abs(label.at.x - at.x) : Math.abs(label.at.y - at.y)
      const outward = start + stop < 0
      // Text in the middle of the wire end that reads on past it, like a port, is a style of its own.
      const endCap = outward && Math.floor(label.justification / 3) === 1 && gap <= grid / 2
      const fix = `Place it at ${this.point(at)}, ${alongX ? 'horizontal' : 'vertical'}, justified ${JUSTIFIED[forward ? 0 : 2]}.`
      if (!outward && start > LABEL_INSET * grid) {
        this.add('label_not_at_end', label.at, `Net label ${label.text} is ${this.length(start)} away from the free end of its wire.`, fix)
      } else if (!endCap && Math.min(start, stop) < -grid / 2) {
        this.add('label_justification', label.at, `Net label ${label.text} runs ${this.length(-Math.min(start, stop))} past the end of its wire.`, fix)
      }
    }
  }

  private keyOf = (p: Pt) => `${p.x.toFixed(2)},${p.y.toFixed(2)}`

  private checkFreeEnds() {
    for (const { at } of this.freeEnds) {
      if (this.labelledEnds.has(this.keyOf(at))) continue
      if (this.d.labels.some((label) => near(at, label.at, this.d.grid) || contains(label.box, at))) continue
      this.add('dangling_wire', at, 'This wire end connects to nothing and has no net label.')
    }
  }

  /** Wires drawn to pins a few microns off the grid turn diagonal when the part is dragged. */
  private checkGrid() {
    for (const part of this.d.parts) {
      const pins = part.pins.map((pin) => ({ pin, x: this.toGrid(pin.tip.x), y: this.toGrid(pin.tip.y) }))
      const size = (o: Pt) => Math.max(Math.abs(o.x), Math.abs(o.y))
      const worst = pins.reduce<(typeof pins)[number] | undefined>((best, o) => (best && size(best) >= size(o) ? best : o), undefined)
      if (!worst || size(worst) < SLANT_MIN || size(worst) > PIN_OFF_MAX) continue
      const off = { x: this.toGrid(part.at.x), y: this.toGrid(part.at.y) }
      const message = `The pins of ${part.designator} are up to ${this.offset(size(worst))} off the grid, so wires to them can come out slanted.`
      let fix: string
      if (!pins.every((o) => near(o, worst, 0.001))) {
        fix = 'They are off by different amounts: correct the pins of the symbol in its library.'
      } else if (size(off) >= 1e-4 && near(off, worst, 0.001)) {
        fix = `The whole part is off: move it to ${this.exact({ x: part.at.x - worst.x, y: part.at.y - worst.y })}, with the wire ends on its pins.`
      } else {
        fix = 'The drawing of the part is shifted from its origin: update the part from its library and redraw its wires.'
      }
      this.add('pin_off_grid', worst.pin.tip, message, fix, part)
    }
  }

  private checkSlanted() {
    const pinAt = (p: Pt) => this.d.pins.findLast((pin) => near(pin.tip, p, 1e-4))
    for (const { line } of this.segments) {
      let [keep, move] = line
      const dx = Math.abs(keep.x - move.x)
      const dy = Math.abs(keep.y - move.y)
      const off = Math.min(dx, dy)
      // Level, or meant to be diagonal.
      if (off < SLANT_MIN || off >= this.d.grid / 2) continue
      let pin = pinAt(keep)
      const other = pinAt(move)
      // The end on a pin stays, or else the one on the grid.
      if ((other && !pin) || (!pin && this.offGrid(move) < this.offGrid(keep))) {
        ;[keep, move, pin] = [move, keep, other]
      }
      const to = dx > dy ? { x: move.x, y: keep.y } : { x: keep.x, y: move.y }
      let message = `This wire is ${this.offset(off)} out of ${dx > dy ? 'level' : 'plumb'}. It turns diagonal when a part on it is dragged.`
      const loose = pin && this.offGrid(keep) > 1e-4 ? pin : undefined
      if (loose) message += ` It ends on pin ${loose.name} of ${loose.part.designator}, which is off the grid.`
      this.add('slanted_wire', move, message, `Move its end from ${this.exact(move)} to ${this.exact(to)}.`, loose?.part)
    }
  }

  /** Supply pins of an IC in a row are normal. A two-pin part, such as a capacitor, sitting on its net is not. */
  private checkPinTaps() {
    for (const pin of this.d.pins) {
      if (pin.part.pins.length !== 2) continue
      let branches = this.d.ends.filter((end) => near(pin.tip, end)).length
      for (const { line } of this.segments) {
        if (near(pin.tip, line[0]) || near(pin.tip, line[1])) branches++
        else if (onSegment(pin.tip, line)) branches += 2
      }
      if (branches < 2) continue
      const junction = { x: pin.tip.x + pin.direction.x * 2 * this.d.grid, y: pin.tip.y + pin.direction.y * 2 * this.d.grid }
      this.add(
        'pin_tap',
        pin.tip,
        `${branches} connections meet right at pin ${pin.name} of ${pin.part.designator}.`,
        `Move the part so that a short wire runs from the pin to the junction, for example at ${this.point(junction)}.`,
        pin.part,
      )
    }
  }

  private checkBodies() {
    const reported = new Set<string>()
    for (const { wire, line } of this.segments) {
      this.d.parts.forEach((part, index) => {
        const { body } = part
        if (!body || body.maxX - body.minX < TOLERANCE || body.maxY - body.minY < TOLERANCE) return
        if (reported.has(`${wire},${index}`) || !crosses(growBox(body, -TOLERANCE), line)) return
        reported.add(`${wire},${index}`)
        this.add('wire_through_body', middle(...line), `A wire crosses the body of ${part.designator}.`, undefined, part)
      })
    }
  }

  /** Everything that text may not overlap; without the pins, body and texts of one part, if given. */
  private obstacles(without?: Part): Obstacle[] {
    const { pins, parts, glyphs, texts } = this.d
    return [
      ...this.segments.map(({ line }) => ({ name: 'a wire', line })),
      ...pins.filter((pin) => pin.part !== without).map((pin) => this.pinObstacle(pin)),
      ...parts.flatMap((part) =>
        part.body && part !== without ? [{ name: `body of ${part.designator}`, box: part.body, isText: false }] : [],
      ),
      ...glyphs.map(({ name, box }) => ({ name, box, isText: false })),
      ...texts.filter((t) => !without || t.part !== without).map((t) => ({ name: nameOf(t), box: t.box, isText: true })),
    ]
  }

  private pinObstacle = (pin: Pin): Obstacle => ({ name: `pin ${pin.part.designator}.${pin.name}`, line: [pin.base, pin.tip] })

  private hits(t: Text, box: Box, obstacles: Obstacle[]): string[] {
    const inner = growBox(box, -TEXT_SHRINK)
    const onWire = t.kind === 'net label' || t.kind === 'port text'
    const lineBox = onWire ? inner : growBox(box, WIRE_CLEARANCE)
    const found: string[] = []
    for (const obstacle of obstacles) {
      if ('line' in obstacle) {
        const { line } = obstacle
        if (t.kind === 'net label' && onSegment(t.at, line, TOLERANCE * 2)) continue
        if (t.kind === 'port text' && line.some((p) => near(t.at, p))) continue
        if (crosses(lineBox, line)) found.push(obstacle.name)
      } else if (obstacle.box !== box && overlaps(inner, obstacle.isText ? growBox(obstacle.box, -TEXT_SHRINK) : obstacle.box)) {
        found.push(obstacle.name)
      }
    }
    return found
  }

  private checkTexts() {
    const obstacles = this.obstacles()
    const seen = new Set<string>()
    const crowded = new Map<Part, Issue[]>()
    for (const t of this.d.texts) {
      const name = nameOf(t)
      const { part } = t
      const hits = this.hits(t, t.box, obstacles).filter((hit) => {
        if (hit === name) return false
        // A part's own text may touch its pins; its body is tested below.
        if (part && (hit.startsWith(`pin ${part.designator}.`) || hit === `body of ${part.designator}`)) return false
        return !(t.kind === 'port text' && hit.startsWith('port '))
      })
      if (part?.body && overlaps(growBox(t.box, -TEXT_SHRINK), part.body)) hits.push('its own body')
      const fresh = [...new Set(hits)].filter((hit) => !seen.has([name, hit].sort(byCode).join('\0'))).sort(byCode)
      for (const hit of fresh) seen.add([name, hit].sort(byCode).join('\0'))
      if (!fresh.length) continue
      const center = middle({ x: t.box.minX, y: t.box.minY }, { x: t.box.maxX, y: t.box.maxY })
      const sentence = `${name[0]!.toUpperCase()}${name.slice(1)} overlaps ${fresh.join(', ')}.`
      const issue = this.add('text_overlap', center, sentence, undefined, part)
      if (part) crowded.set(part, [...(crowded.get(part) ?? []), issue])
    }
    for (const [part, issues] of crowded) {
      const fix = this.roomForTexts(part)
      for (const issue of issues) issue.fix = fix
    }
  }

  /** The first of the usual arrangements around the part that overlaps nothing, or else the one that overlaps least. */
  private roomForTexts(part: Part): string | undefined {
    if (!part.body) return undefined
    const body = part.body
    const texts = part.texts.toSorted(
      (a, b) => Number(a.kind !== 'designator') - Number(b.kind !== 'designator') || byCode(a.name, b.name),
    )
    const obstacles = [...this.obstacles(part), ...part.pins.map(this.pinObstacle)]
    let best: { hits: number; layout: string; places: [Pt, number][] } | undefined
    for (const [layout, places] of this.arrangements(part, body, texts)) {
      const boxes = texts.map((t, i) => textBox(places[i]![0], t.width, t.height, 0, places[i]![1]))
      let hits = 0
      boxes.forEach((box, i) => {
        hits += this.hits(texts[i]!, box, obstacles).length
        const inner = growBox(box, -TEXT_SHRINK)
        for (const other of [body, ...boxes.slice(i + 1)]) if (overlaps(inner, other)) hits++
      })
      if (!best || hits < best.hits) best = { hits, layout, places }
      if (!hits) break
    }
    if (!best) return undefined
    const list = best.places.map(([at, j], i) => `${texts[i]!.name} at ${this.point(at)} ${JUSTIFIED[j]}`).join('; ')
    return best.hits
      ? `There is no free place next to the part. The least crowded is ${best.layout}: ${list}.`
      : `Free place, ${best.layout}: ${list}.`
  }

  private arrangements(part: Part, body: Box, texts: Text[]): [string, [Pt, number][]][] {
    const { minX: l, minY: b, maxX: r, maxY: t } = body
    const { grid } = this.d
    const line = Math.max(...texts.map((each) => each.height))
    const n = texts.length
    const c = middle({ x: l, y: b }, { x: r, y: t })
    const gap = Math.max(grid / 2, 2)
    const row = (place: (k: number) => [number, number, number], count = n): [Pt, number][] =>
      Array.from({ length: count }, (_, k) => {
        const [x, y, justification] = place(k)
        return [{ x, y }, justification]
      })
    const stack = (x: number, justification: number, top: number) => row((k) => [x, top - line * (k + 0.5), justification])
    const found: [string, [Pt, number][]][] = []
    if (part.pins.length === 2) {
      if (Math.abs(part.pins[0]!.tip.x - part.pins[1]!.tip.x) < TOLERANCE) {
        const top = c.y + (line * n) / 2
        found.push(['right of the body', stack(r + gap, 3, top)])
        if (n >= 2) {
          const rest = row((k) => [r + gap, c.y - line * k, 3], n - 1)
          found.push(['designator left, value right', [[{ x: l - gap, y: c.y }, 5], ...rest]])
        }
        found.push(['left of the body', stack(l - gap, 5, top)])
      } else {
        found.push(['above the body', row((k) => [c.x, t + gap + line * (n - 1 - k), 1])])
        if (n >= 2) {
          const rest = row((k) => [c.x, b - gap - line * k, 7], n - 1)
          found.push(['designator above, value below', [[{ x: c.x, y: t + gap }, 1], ...rest]])
        }
        found.push(['below the body', row((k) => [c.x, b - gap - line * (k + 1), 1])])
      }
    } else {
      const rest = row((k) => [l, b - gap - line * k, 6], n - 1)
      found.push(['designator above, rest below', [[{ x: l, y: t + gap }, 0], ...rest]])
      found.push(['all above', row((k) => [l, t + gap + line * (n - 1 - k), 0])])
      found.push(['all below', row((k) => [l, b - gap - line * k, 6])])
      found.push(['right of the body', stack(r + gap, 3, t)])
    }
    const further = (value: number, low: number, high: number) => value + (value > high ? grid : value < low ? -grid : 0)
    return [
      ...found,
      ...found.map(([name, places]): [string, [Pt, number][]] => [
        `${name}, one grid further out`,
        places.map(([p, j]) => [{ x: further(p.x, c.x, c.x), y: further(p.y, b, t) }, j]),
      ]),
    ]
  }

  /** Altium itself puts the first entry a grid below the top edge, and both texts above the symbol. */
  private checkSheetSymbols() {
    const { grid } = this.d
    const wanted = Math.ceil(10 / grid - 1e-6) * grid
    for (const { box, name, file, offsets } of this.d.symbols) {
      const label = name?.text || file?.text || 'without a name'
      const first = Math.min(...offsets)
      if (offsets.length && first > wanted + grid / 2) {
        this.add(
          'sheet_entry_margin',
          { x: box.minX, y: box.maxY - first },
          `The first entry of sheet symbol ${label} is ${this.length(first)} below the top edge.`,
          `Move the entries up by ${this.length(first - wanted)}.`,
        )
      }
      const low = [name, file].filter((t) => t !== undefined && t.box.minY < box.maxY - TOLERANCE)
      if (low.length) {
        const what = low.map((t) => (t!.kind === 'sheet designator' ? 'designator' : 'file name')).join(' and ')
        this.add(
          'sheet_symbol_text',
          low[0]!.at,
          `The ${what} of sheet symbol ${label} ${low.length > 1 ? 'are' : 'is'} not above it.`,
          `Put the file name at ${this.point({ x: box.minX, y: box.maxY })} and the designator at ${this.point({ x: box.minX, y: box.maxY + 10 })}, both justified bottom left.`,
        )
      }
    }
  }
}

/** Texts are measured with the bundled font widths, unless another measure is given. */
export const checkDrafting = (doc: AltiumSchDoc, sheet: Sheet, index: number, measure: MeasureText = measureText): Issue[] =>
  new Checker(new Drawing(doc, sheet, measure), index).run()
