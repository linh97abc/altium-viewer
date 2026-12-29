import {
  type AltiumRecord,
  type AltiumSchDoc,
  getSchematicCoordinate,
  getSchematicRecordPoints,
  serializeAltiumSheetToSvg,
} from 'altiumts'
import { evaluateExpression, type Lookup } from './expressions.ts'
import { type Box, boxOf, type Pt } from './geometry.ts'

export interface SheetPin {
  number: string
  name: string
  electrical: string
  /** Electrically active end of the pin. */
  tip: Pt
  base: Pt
  hidden: boolean
  /** Net a hidden power pin attaches to without a wire. */
  hiddenNet?: string
}

export interface SheetComponent {
  designator: string
  /** Designator plus part letter for multi-part components, e.g. U1B. */
  label: string
  part: number
  partCount: number
  uniqueId: string
  libReference: string
  description: string
  comment: string
  footprint: string
  parameters: Record<string, string>
  pins: SheetPin[]
  box: Box
}

export interface NamedPoint {
  name: string
  at: Pt
}

export interface SheetPort {
  name: string
  io: string
  ends: [Pt, Pt]
}

export interface SheetEntry {
  name: string
  io: string
  at: Pt
}

export interface SheetSymbol {
  name: string
  fileName: string
  box: Box
  entries: SheetEntry[]
}

export interface Sheet {
  name: string
  fileName: string
  path: string
  width: number
  height: number
  components: SheetComponent[]
  wires: Pt[][]
  buses: Pt[][]
  junctions: Pt[]
  netLabels: NamedPoint[]
  powerPorts: NamedPoint[]
  ports: SheetPort[]
  symbols: SheetSymbol[]
  hasHarness: boolean
  /** Text frames and notes, whose text wraps and may be cut off in the drawing. */
  notes: { text: string; box: Box }[]
  /** Free text, notes and text frames, for reading a sheet without looking at it. */
  texts: string[]
  parameters: Record<string, string>
}

const ELECTRICAL = ['input', 'io', 'output', 'open-collector', 'passive', 'hi-z', 'open-emitter', 'power']
const IO = ['unspecified', 'output', 'input', 'bidirectional']
const DIRECTIONS: Pt[] = [
  { x: 1, y: 0 },
  { x: 0, y: 1 },
  { x: -1, y: 0 },
  { x: 0, y: -1 },
]

const text = (record: AltiumRecord, key: string) => record.getDecoded(key) ?? ''
const coordinate = (record: AltiumRecord, key: string, fallback = 0) =>
  getSchematicCoordinate(record, { key, fallback })
const location = (record: AltiumRecord): Pt => ({
  x: coordinate(record, 'LOCATION.X'),
  y: coordinate(record, 'LOCATION.Y'),
})

/** `~` escapes and `\` overbars are drawing hints, not part of a net or pin name. */
export const plainName = (name: string) => name.replaceAll('\\', '').trim()

function readPin(record: AltiumRecord): SheetPin {
  const conglomerate = record.getNumber('PINCONGLOMERATE')
  const direction = DIRECTIONS[(conglomerate ?? record.getNumber('ORIENTATION') ?? 0) & 3]!
  const length = coordinate(record, 'PINLENGTH', 10)
  const base = location(record)
  const hidden = record.getBoolean('ISHIDDEN') === true || ((conglomerate ?? 0) & 4) !== 0
  return {
    number: text(record, 'DESIGNATOR'),
    name: plainName(text(record, 'NAME')),
    electrical: ELECTRICAL[record.getNumber('ELECTRICAL') ?? 0] ?? 'unknown',
    base,
    tip: { x: base.x + direction.x * length, y: base.y + direction.y * length },
    hidden,
    hiddenNet: (hidden && text(record, 'HIDDENNETNAME')) || undefined,
  }
}

const cornerPoints = (record: AltiumRecord): Pt[] => [
  location(record),
  { x: coordinate(record, 'CORNER.X'), y: coordinate(record, 'CORNER.Y') },
]

function graphicPoints(record: AltiumRecord): Pt[] {
  const kind = record.recordKind
  if (kind === '5' || kind === '6' || kind === '7') return getSchematicRecordPoints(record)
  if (kind === '10' || kind === '13' || kind === '14') {
    return cornerPoints(record)
  }
  if (kind === '8' || kind === '11' || kind === '12') {
    const { x, y } = location(record)
    const rx = coordinate(record, 'RADIUS', 1)
    const ry = coordinate(record, 'SECONDARYRADIUS', rx)
    return [
      { x: x - rx, y: y - ry },
      { x: x + rx, y: y + ry },
    ]
  }
  return []
}

function readComponent(doc: AltiumSchDoc, record: AltiumRecord): SheetComponent {
  const part = record.getNumber('CURRENTPARTID') ?? 1
  const displayMode = record.getNumber('DISPLAYMODE') ?? 0
  // Part 0 is a hidden pseudo-part that holds pins shared by every real part.
  const partCount = Math.max((record.getNumber('PARTCOUNT') ?? 2) - 1, 1)
  const owned = doc.getOwnedRecords(record)
  const pins: SheetPin[] = []
  const outline: Pt[] = []
  const parameters: Record<string, string> = {}
  let designator = ''
  let footprint = ''

  for (const child of owned) {
    const kind = child.recordKind
    if (kind === '34') designator = text(child, 'TEXT')
    else if (kind === '41') {
      const name = text(child, 'NAME')
      if (name) parameters[name] = text(child, 'TEXT')
    } else if (kind === '44') {
      for (const model of doc.getOwnedRecords(child)) {
        if (model.recordKind !== '45' || text(model, 'MODELTYPE').toUpperCase() !== 'PCBLIB') continue
        if (!footprint || model.getBoolean('ISCURRENT')) footprint = text(model, 'MODELNAME')
      }
    } else {
      const ownerPart = child.getNumber('OWNERPARTID') ?? 0
      if (ownerPart > 0 && ownerPart !== part) continue
      if (ownerPart > 0 && (child.getNumber('OWNERPARTDISPLAYMODE') ?? 0) !== displayMode) continue
      if (kind === '2') {
        const pin = readPin(child)
        pins.push(pin)
        if (!pin.hidden) outline.push(pin.base, pin.tip)
      } else outline.push(...graphicPoints(child))
    }
  }

  const at = location(record)
  const lookup = lookupIn(parameters)
  for (const [name, value] of Object.entries(parameters)) parameters[name] = evaluateExpression(value, lookup)
  return {
    designator,
    label: partCount > 1 ? designator + partSuffix(part) : designator,
    part,
    partCount,
    uniqueId: text(record, 'UNIQUEID'),
    libReference: text(record, 'LIBREFERENCE'),
    description: text(record, 'COMPONENTDESCRIPTION'),
    comment: lookup('Comment') ?? '',
    footprint,
    parameters,
    pins,
    box: boxOf(outline) ?? { minX: at.x, minY: at.y, maxX: at.x, maxY: at.y },
  }
}

function partSuffix(part: number): string {
  let suffix = ''
  for (let n = part; n > 0; n = Math.floor((n - 1) / 26)) suffix = String.fromCharCode(65 + ((n - 1) % 26)) + suffix
  return suffix
}

export function lookupIn(...scopes: Record<string, string>[]): Lookup {
  const maps = scopes.map((scope) => new Map(Object.entries(scope).map(([k, v]) => [k.toLowerCase(), v])))
  return (name) => {
    const key = name.toLowerCase()
    let placeholder: string | undefined
    for (const map of maps) {
      const value = map.get(key)
      if (value === undefined) continue
      // "*" is Altium's "not filled in" marker; a wider scope may have the value.
      if (value !== '*') return value
      placeholder = value
    }
    return placeholder
  }
}

function readSymbol(doc: AltiumSchDoc, record: AltiumRecord): SheetSymbol {
  const at = location(record)
  const width = coordinate(record, 'XSIZE')
  const height = coordinate(record, 'YSIZE')
  const symbol: SheetSymbol = {
    name: '',
    fileName: '',
    box: { minX: at.x, minY: at.y - height, maxX: at.x + width, maxY: at.y },
    entries: [],
  }
  for (const child of doc.getOwnedRecords(record)) {
    if (child.recordKind === '32') symbol.name = text(child, 'TEXT')
    else if (child.recordKind === '33') symbol.fileName = text(child, 'TEXT')
    else if (child.recordKind === '16') {
      const side = child.getNumber('SIDE') ?? 0
      // Entry offsets are stored in grid steps of 10 units, with a separate fraction.
      const offset =
        (child.getNumber('DISTANCEFROMTOP') ?? 0) * 10 + (child.getNumber('DISTANCEFROMTOP_FRAC1') ?? 0) / 100_000
      symbol.entries.push({
        name: plainName(text(child, 'NAME')),
        io: IO[child.getNumber('IOTYPE') ?? 0] ?? 'unspecified',
        at:
          side === 1
            ? { x: at.x + width, y: at.y - offset }
            : side === 2
              ? { x: at.x + offset, y: at.y }
              : side === 3
                ? { x: at.x + offset, y: at.y - height }
                : { x: at.x, y: at.y - offset },
      })
    }
  }
  return symbol
}

function readPort(record: AltiumRecord): SheetPort {
  const style = record.getNumber('STYLE') ?? 0
  const vertical = style >= 4 && style <= 7
  const width = coordinate(record, 'WIDTH')
  const start = location(record)
  return {
    name: plainName(text(record, 'NAME')),
    io: IO[record.getNumber('IOTYPE') ?? 0] ?? 'unspecified',
    ends: [start, vertical ? { x: start.x, y: start.y + width } : { x: start.x + width, y: start.y }],
  }
}

/** Harness connectors live in a side stream that the parser leaves undecoded. */
function usesHarness(doc: AltiumSchDoc): boolean {
  const additional = doc.compoundFile?.streams.find((stream) => stream.path.at(-1) === 'Additional')
  return additional !== undefined && new TextDecoder('latin1').decode(additional.content).includes('|RECORD=215|')
}

export function readSheet(doc: AltiumSchDoc, path: string): Sheet {
  const fileName = path.split(/[\\/]/).pop()!
  const viewBox = /viewBox="0 0 ([\d.]+) ([\d.]+)"/.exec(
    // Rendering an empty region is the cheapest public way to learn the paper size.
    serializeAltiumSheetToSvg(
      doc.records.filter((r) => r.recordKind === '31'),
      { margin: 0, showBorder: false },
    ),
  )
  const sheet: Sheet = {
    name: fileName.replace(/\.schdoc$/i, ''),
    fileName,
    path,
    width: Number(viewBox?.[1] ?? 1150),
    height: Number(viewBox?.[2] ?? 760),
    components: [],
    wires: [],
    buses: [],
    junctions: [],
    netLabels: [],
    powerPorts: [],
    ports: [],
    symbols: [],
    hasHarness: usesHarness(doc),
    notes: [],
    texts: [],
    parameters: {},
  }
  for (const record of doc.records) {
    switch (record.recordKind) {
      case '1':
        sheet.components.push(readComponent(doc, record))
        break
      case '15':
        sheet.symbols.push(readSymbol(doc, record))
        break
      case '17':
        sheet.powerPorts.push({ name: plainName(text(record, 'TEXT')), at: location(record) })
        break
      case '18':
        sheet.ports.push(readPort(record))
        break
      case '25':
        sheet.netLabels.push({ name: plainName(text(record, 'TEXT')), at: location(record) })
        break
      case '26':
        sheet.buses.push(getSchematicRecordPoints(record))
        break
      case '27':
        sheet.wires.push(getSchematicRecordPoints(record))
        break
      case '29':
        sheet.junctions.push(location(record))
        break
      case '4':
      case '28':
      case '209':
        if (!doc.getParent(record)) {
          const value = text(record, 'TEXT').replaceAll('~1', '\n')
          sheet.texts.push(value)
          if (record.recordKind !== '4') sheet.notes.push({ text: value, box: boxOf(cornerPoints(record))! })
        }
        break
      case '41':
        if (!doc.getParent(record)) {
          const name = text(record, 'NAME')
          if (name) sheet.parameters[name] = text(record, 'TEXT')
        }
        break
    }
  }
  return sheet
}

/**
 * Files leave out the text of an empty parameter. altiumts then draws the parameter's name instead,
 * on top of its neighbours, while Altium draws nothing unless the name is to be shown.
 */
export function blankEmptyParameters(doc: AltiumSchDoc): void {
  const empty = doc.records.filter(
    (record) =>
      record.recordKind === '41' && record.getDecoded('TEXT') === undefined && record.getBoolean('SHOWNAME') !== true,
  )
  for (const record of empty) record.set('TEXT', '')
}

/**
 * Replace `=Param` expressions by their values in the parsed document, so the
 * renderer draws what Altium shows. The document is only ever held in memory.
 */
export function resolveTexts(doc: AltiumSchDoc, sheet: Sheet, projectScope: Record<string, string>): void {
  const sheetLookup = lookupIn(sheet.parameters, projectScope)
  const componentLookups = new Map<AltiumRecord, Lookup>()
  // Every write invalidates the document's index, so look everything up first.
  const changes: [AltiumRecord, string][] = []
  for (const record of doc.records) {
    const kind = record.recordKind
    if (kind !== '4' && kind !== '41' && kind !== '28' && kind !== '209') continue
    const raw = record.getDecoded('TEXT')
    if (!raw?.startsWith('=')) continue
    const parent = doc.getParent(record)
    let lookup = sheetLookup
    if (parent?.recordKind === '1') {
      lookup =
        componentLookups.get(parent) ??
        lookupIn(
          Object.fromEntries(
            doc
              .getOwnedRecords(parent)
              .filter((r) => r.recordKind === '41')
              .map((r) => [text(r, 'NAME'), text(r, 'TEXT')]),
          ),
          sheet.parameters,
          projectScope,
        )
      componentLookups.set(parent, lookup)
    }
    const value = evaluateExpression(raw, lookup)
    if (value !== raw) changes.push([record, value])
  }
  for (const [record, value] of changes) {
    // record.set() is case-sensitive while files spell the key "Text".
    for (const field of record.fields) if (/^(%UTF8%)?TEXT$/i.test(field.key)) field.value = value
  }
  for (const note of sheet.notes) note.text = evaluateExpression(note.text, sheetLookup)
  sheet.texts = sheet.texts.map((value) => evaluateExpression(value, sheetLookup)).filter((t) => t.trim())
}
