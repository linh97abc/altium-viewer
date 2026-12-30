/** Small ASCII schematics, so the tests need no design files. */
import { AltiumProject } from '../src/core/project.ts'

type Fields = Record<string, string | number>
const line = (fields: Fields) => Object.entries(fields).map(([k, v]) => `|${k}=${v}`).join('')

export class SheetBuilder {
  private readonly records: Fields[]
  /** Harness objects, which files keep in a stream of their own. */
  private readonly additional: Fields[] = []

  constructor(settings: Fields = {}) {
    this.records = [{ RECORD: 31, SHEETSTYLE: 0, ...settings }]
  }

  add(fields: Fields): number {
    this.records.push(fields)
    return this.records.length - 1
  }

  wire(...points: [number, number][]): this {
    const fields: Fields = { RECORD: 27, LocationCount: points.length }
    points.forEach(([x, y], i) => {
      fields[`X${i + 1}`] = x
      fields[`Y${i + 1}`] = y
    })
    this.add(fields)
    return this
  }

  junction(x: number, y: number): this {
    this.add({ RECORD: 29, 'Location.X': x, 'Location.Y': y })
    return this
  }

  label(name: string, x: number, y: number): this {
    this.add({ RECORD: 25, 'Location.X': x, 'Location.Y': y, Text: name })
    return this
  }

  power(name: string, x: number, y: number): this {
    this.add({ RECORD: 17, 'Location.X': x, 'Location.Y': y, Text: name })
    return this
  }

  port(name: string, x: number, y: number, width = 50): this {
    this.add({ RECORD: 18, 'Location.X': x, 'Location.Y': y, Width: width, Name: name })
    return this
  }

  /** A part whose pins are active exactly at the given points. */
  part(designator: string, pins: Record<string, [number, number]>, parameters: Record<string, string> = {}, extra: Fields = {}): this {
    const [x, y] = Object.values(pins)[0]!
    const owner = this.add({ RECORD: 1, LibReference: 'PART', PartCount: 2, CurrentPartId: 1, 'Location.X': x, 'Location.Y': y, ...extra })
    for (const [number, at] of Object.entries(pins)) {
      this.add({
        RECORD: 2,
        OwnerIndex: owner,
        OwnerPartId: extra.CurrentPartId ?? 1,
        PinLength: 10,
        PinConglomerate: 0,
        'Location.X': at[0] - 10,
        'Location.Y': at[1],
        Designator: number,
        Name: number,
      })
    }
    this.add({ RECORD: 34, OwnerIndex: owner, Text: designator, Name: 'Designator' })
    for (const [name, value] of Object.entries(parameters)) this.add({ RECORD: 41, OwnerIndex: owner, Name: name, Text: value })
    return this
  }

  sheetSymbol(file: string, entries: string[], x: number, y: number): this {
    const owner = this.add({ RECORD: 15, 'Location.X': x, 'Location.Y': y, XSize: 100, YSize: 100 })
    entries.forEach((name, i) => this.add({ RECORD: 16, OwnerIndex: owner, Side: 0, DistanceFromTop: i + 1, Name: name }))
    this.add({ RECORD: 32, OwnerIndex: owner, Text: file.replace('.SchDoc', '') })
    this.add({ RECORD: 33, OwnerIndex: owner, Text: file })
    return this
  }

  /** A connector with its signal harness attached 50 below the top of the left side. */
  harnessConnector(type: string, entries: string[], x: number, y: number): this {
    const owner = this.additional.push({ RECORD: 215, 'Location.X': x, 'Location.Y': y, XSize: 50, YSize: 100, PrimaryConnectionPosition: 50 }) - 1
    // Altium leaves out an index of 0.
    const owned: Fields = owner ? { OwnerIndex: owner } : {}
    entries.forEach((name, i) => this.additional.push({ RECORD: 216, ...owned, DistanceFromTop: i + 1, Name: name }))
    this.additional.push({ RECORD: 217, ...owned, Text: type })
    return this
  }

  harness(...points: [number, number][]): this {
    const fields: Fields = { RECORD: 218, LocationCount: points.length }
    points.forEach(([x, y], i) => Object.assign(fields, { [`X${i + 1}`]: x, [`Y${i + 1}`]: y }))
    this.additional.push(fields)
    return this
  }

  /** An ASCII file, or a binary one when there are harnesses, which only those have. */
  bytes(): Uint8Array {
    // Owner indexes count from the record after the header, as in real files.
    const header = (kind: string) => `|HEADER=Protel for Windows - Schematic Capture ${kind} File Version 5.0`
    if (!this.additional.length) return new TextEncoder().encode([header('Ascii'), ...this.records.map(line)].join('\r\n'))
    const stream = (records: Fields[]) => recordStream([header('Binary'), ...records.map(line)])
    return compoundFile({ FileHeader: stream(this.records), Additional: stream(this.additional) })
  }
}

function recordStream(records: string[]): Buffer {
  return Buffer.concat(
    records.flatMap((record) => {
      const body = Buffer.from(`${record}\0`, 'latin1')
      const length = Buffer.alloc(4)
      length.writeUInt32LE(body.length)
      return [length, body]
    }),
  )
}

/** The smallest OLE compound file that holds these streams. Each is padded to 4096 bytes, so that none is a "mini" stream. */
function compoundFile(streams: Record<string, Buffer>): Uint8Array {
  const SECTOR = 512
  const [FREE, END, FAT] = [0xffffffff, 0xfffffffe, 0xfffffffd]
  const padded = (data: Buffer) => Buffer.concat([data, Buffer.alloc((SECTOR - (data.length % SECTOR)) % SECTOR)])
  const fat = [FAT, END]
  const entry = (name: string, type: number, start: number, size: number, child = FREE, right = FREE) => {
    const bytes = Buffer.alloc(128)
    bytes.write(name, 'utf16le')
    bytes.writeUInt16LE((name.length + 1) * 2, 64)
    bytes.set([type, 1], 66)
    ;[FREE, right, child].forEach((id, i) => bytes.writeUInt32LE(id, 68 + 4 * i))
    bytes.writeUInt32LE(start, 116)
    bytes.writeUInt32LE(size, 120)
    return bytes
  }
  const names = Object.keys(streams)
  const directory = [entry('Root Entry', 5, END, 0, 1)]
  const contents = names.map((name, i) => {
    // A record of blanks fills the stream up.
    const filler = recordStream([`|RECORD=0|FILLER=${' '.repeat(4096)}`])
    const data = Buffer.concat([streams[name]!, filler])
    const start = fat.length
    const sectors = Math.ceil(data.length / SECTOR)
    for (let k = 1; k <= sectors; k++) fat.push(k < sectors ? start + k : END)
    directory.push(entry(name, 2, start, data.length, FREE, i + 1 < names.length ? i + 2 : FREE))
    return padded(data)
  })
  while (directory.length % 4) directory.push(Buffer.alloc(128))
  const header = Buffer.alloc(SECTOR, 0xff)
  header.fill(0, 0, 76)
  header.set([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1])
  ;[0x3e, 3, 0xfffe, 9, 6].forEach((value, i) => header.writeUInt16LE(value, 24 + 2 * i))
  ;[0, 1, 1, 0, 4096, END, 0, END, 0, 0].forEach((value, i) => header.writeUInt32LE(value, 40 + 4 * i))
  const table = Buffer.alloc(SECTOR, 0xff)
  if (fat.length > SECTOR / 4) throw new Error('the sheet is too large for this fixture')
  fat.forEach((next, i) => table.writeUInt32LE(next, 4 * i))
  return new Uint8Array(Buffer.concat([header, table, ...directory, ...contents]))
}

export const sheet = (settings?: Fields) => new SheetBuilder(settings)

/** Sheets on disk are there to be read, but not listed in the project. */
export function openFixture(
  sheets: Record<string, SheetBuilder>,
  design = '',
  rest = '',
  onDisk: Record<string, SheetBuilder> = {},
): Promise<AltiumProject> {
  const documents = Object.keys(sheets).map((name, i) => `[Document${i + 1}]\r\nDocumentPath=${name}`)
  const files: Record<string, Uint8Array> = {
    '/p/Test.PrjPcb': new TextEncoder().encode(['[Design]', design, ...documents, rest].join('\r\n')),
    ...Object.fromEntries(
      Object.entries({ ...sheets, ...onDisk }).map(([name, builder]) => [`/p/${name.replaceAll('\\', '/')}`, builder.bytes()]),
    ),
  }
  return AltiumProject.open('/p/Test.PrjPcb', async (path) => {
    const bytes = files[path]
    if (!bytes) throw new Error(`missing ${path}`)
    return bytes
  })
}

/** Nets as { name: "R1.1 R2.1" }, the form every connectivity test compares. */
export const netsOf = (project: AltiumProject) =>
  Object.fromEntries(project.nets.map((net) => [net.name, net.pins.map((p) => `${p.designator}.${p.pin}`).join(' ')]))
