/** Small ASCII schematics, so the tests need no design files. */
import { AltiumProject } from '../src/core/project.ts'

type Fields = Record<string, string | number>
const line = (fields: Fields) => Object.entries(fields).map(([k, v]) => `|${k}=${v}`).join('')

export class SheetBuilder {
  private readonly records: Fields[]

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

  text(): string {
    // Owner indexes count from the record after the header, as in real files.
    return ['|HEADER=Protel for Windows - Schematic Capture Ascii File Version 5.0', ...this.records.map(line)].join('\r\n')
  }
}

export const sheet = (settings?: Fields) => new SheetBuilder(settings)

export function openFixture(sheets: Record<string, SheetBuilder>, design = '', rest = ''): Promise<AltiumProject> {
  const documents = Object.keys(sheets).map((name, i) => `[Document${i + 1}]\r\nDocumentPath=${name}`)
  const files: Record<string, string> = {
    '/p/Test.PrjPcb': ['[Design]', design, ...documents, rest].join('\r\n'),
    ...Object.fromEntries(Object.entries(sheets).map(([name, builder]) => [`/p/${name}`, builder.text()])),
  }
  return AltiumProject.open('/p/Test.PrjPcb', async (path) => {
    const text = files[path]
    if (text === undefined) throw new Error(`missing ${path}`)
    return new TextEncoder().encode(text)
  })
}

/** Nets as { name: "R1.1 R2.1" }, the form every connectivity test compares. */
export const netsOf = (project: AltiumProject) =>
  Object.fromEntries(project.nets.map((net) => [net.name, net.pins.map((p) => `${p.designator}.${p.pin}`).join(' ')]))
