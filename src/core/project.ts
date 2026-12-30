import { AltiumBinaryPcbDoc, AltiumPcbDoc, AltiumSchDoc, parseAltiumFile, serializeAltiumSheetToSvg } from 'altiumts'
import { checkDrafting } from './checks/drafting.ts'
import { checkHierarchy } from './checks/hierarchy.ts'
import type { Issue } from './checks/issue.ts'
import { correctFontSizes } from './font-size.ts'
import { type Box, SHEET_MARGIN } from './geometry.ts'
import { dashLines } from './line-style.ts'
import { automaticScope, buildNets, type Net, type NetScope } from './netlist.ts'
import { type PcbDocument, readPcb, renderPcb } from './pcb.ts'
import { baseName, resolvePath } from './paths.ts'
import type { PcbModel, PcbRenderOptions } from './pcb-model.ts'
import { type ProjectFile, readProjectFile } from './project-file.ts'
import { blankEmptyParameters, lookupIn, readSheet, resolveTexts, type Sheet, type SheetComponent } from './sheet.ts'

/** Reads one file; paths are absolute and use the host's separator. */
export type ReadFile = (path: string) => Promise<Uint8Array>

export interface ComponentPin {
  number: string
  name: string
  electrical: string
  net: string
}

export interface Component {
  designator: string
  comment: string
  value: string
  description: string
  footprint: string
  libReference: string
  manufacturer: string
  partNumber: string
  parameters: Record<string, string>
  pins: ComponentPin[]
  /** Where each part is drawn. */
  places: { sheet: number; label: string; box: Box }[]
}

export interface BomLine {
  designators: string[]
  quantity: number
  value: string
  footprint: string
  libReference: string
  description: string
  manufacturer: string
  partNumber: string
}

export interface ProjectInfo {
  name: string
  path: string
  scope: NetScope
  sheets: { name: string; fileName: string; path: string; components: number }[]
  pcbs: { fileName: string; path: string }[]
  parameters: Record<string, string>
  variants: { name: string; notFitted: string[] }[]
  components: number
  nets: number
  warnings: string[]
}

const natural = (a: string, b: string) => a.localeCompare(b, 'en', { numeric: true })

export class AltiumProject {
  readonly path: string
  readonly file: ProjectFile | undefined
  readonly sheets: Sheet[]
  readonly components: Component[]
  readonly nets: Net[]
  readonly scope: NetScope
  readonly pcbPaths: string[]
  readonly warnings: string[]
  private readonly documents: AltiumSchDoc[]
  private readonly read: ReadFile
  private readonly pcbs = new Map<number, Promise<{ doc: PcbDocument; model: PcbModel }>>()

  private constructor(init: {
    path: string
    read: ReadFile
    file: ProjectFile | undefined
    documents: AltiumSchDoc[]
    sheets: Sheet[]
    pcbPaths: string[]
    warnings: string[]
  }) {
    this.path = init.path
    this.read = init.read
    this.file = init.file
    this.documents = init.documents
    this.sheets = init.sheets
    this.pcbPaths = init.pcbPaths
    this.warnings = init.warnings
    const requested = init.file?.scope ?? 'automatic'
    this.scope = requested === 'automatic' ? automaticScope(init.sheets) : requested
    this.nets = buildNets(init.sheets, {
      scope: this.scope,
      portsNameNets: init.file?.portsNameNets ?? false,
      entriesNameNets: init.file?.entriesNameNets ?? true,
      powerPortsFirst: init.file?.powerPortsFirst ?? false,
      powerPortsLocal: init.file?.powerPortsLocal ?? false,
    })
    this.components = mergeComponents(init.sheets, this.nets)
  }

  /** Open a .PrjPcb, or a lone .SchDoc / .PcbDoc as a one-document project. */
  static async open(path: string, read: ReadFile): Promise<AltiumProject> {
    const warnings: string[] = []
    const file = /\.prjpcb$/i.test(path) ? readProjectFile(await read(path)) : undefined
    const paths = file ? file.documents.map((document) => resolvePath(path, document)) : [path]
    const loaded = await Promise.all(
      paths
        .filter((p) => /\.schdoc$/i.test(p))
        .map(async (sheetPath) => {
          try {
            const { document } = parseAltiumFile(await read(sheetPath))
            if (!(document instanceof AltiumSchDoc)) throw new Error('not a schematic')
            return { document, sheet: readSheet(document, sheetPath) }
          } catch (error) {
            warnings.push(`Could not read ${baseName(sheetPath)}: ${error instanceof Error ? error.message : error}`)
            return undefined
          }
        }),
    )
    const sheets = loaded.filter((entry) => entry !== undefined)
    warnings.push(...limitations(sheets.map((s) => s.sheet)))
    sheets.forEach(({ document, sheet }, index) => {
      blankEmptyParameters(document)
      resolveTexts(document, sheet, {
        ...file?.parameters,
        ProjectName: baseName(path),
        DocumentName: sheet.fileName,
        SheetNumber: String(index + 1),
        SheetTotal: String(sheets.length),
      })
    })
    return new AltiumProject({
      path,
      read,
      file,
      documents: sheets.map((s) => s.document),
      sheets: sheets.map((s) => s.sheet),
      pcbPaths: paths.filter((p) => /\.pcbdoc$/i.test(p)),
      warnings,
    })
  }

  info(): ProjectInfo {
    return {
      name: baseName(this.path).replace(/\.[^.]+$/, ''),
      path: this.path,
      scope: this.scope,
      sheets: this.sheets.map((sheet) => ({
        name: sheet.name,
        fileName: sheet.fileName,
        path: sheet.path,
        components: sheet.components.length,
      })),
      pcbs: this.pcbPaths.map((path) => ({ fileName: baseName(path), path })),
      parameters: this.file?.parameters ?? {},
      variants: (this.file?.variants ?? []).map(({ name, notFitted }) => ({ name, notFitted })),
      components: this.components.length,
      nets: this.nets.length,
      warnings: this.warnings,
    }
  }

  sheetSvg(index: number): string {
    const document = this.documents[index]
    if (!document) throw new RangeError(`No sheet number ${index + 1}`)
    const svg = serializeAltiumSheetToSvg(document, { margin: SHEET_MARGIN, title: this.sheets[index]!.name })
    return correctFontSizes(dashLines(svg, document, SHEET_MARGIN))
  }

  /** What makes a sheet hard to read, or a connection easy to miss. */
  checkSheet(index: number): Issue[] {
    const document = this.documents[index]
    if (!document) throw new RangeError(`No sheet number ${index + 1}`)
    return checkDrafting(document, this.sheets[index]!, index)
  }

  /** Whether the sheet symbols match their child sheets. A lone sheet has no project to look in. */
  async checkHierarchy(): Promise<Issue[]> {
    if (!this.file) return []
    return checkHierarchy(this.path, this.sheets, async (path) => {
      try {
        const { document } = parseAltiumFile(await this.read(path))
        return document instanceof AltiumSchDoc ? readSheet(document, path) : undefined
      } catch {
        return undefined
      }
    })
  }

  /** Everything the checks find, connections first. */
  async check(): Promise<Issue[]> {
    return [...(await this.checkHierarchy()), ...this.sheets.flatMap((_, index) => this.checkSheet(index))]
  }

  component(designator: string): Component | undefined {
    const key = designator.trim().toUpperCase()
    return this.components.find((c) => c.designator.toUpperCase() === key)
  }

  /** Exact name first, then any alias (a port or label that lost the naming contest). */
  netsNamed(name: string): Net[] {
    const key = name.trim().toUpperCase()
    const exact = this.nets.filter((net) => net.name.toUpperCase() === key)
    return exact.length ? exact : this.nets.filter((net) => net.aliases.some((a) => a.toUpperCase() === key))
  }

  bom(variantName?: string): BomLine[] {
    const variant = variantName
      ? this.file?.variants.find((v) => v.name.toLowerCase() === variantName.toLowerCase())
      : undefined
    if (variantName && !variant) throw new Error(`No variant "${variantName}"`)
    const skipped = new Set(variant?.notFitted)
    const lines = new Map<string, BomLine>()
    for (const component of this.components) {
      if (skipped.has(component.designator)) continue
      const line: BomLine = {
        designators: [component.designator],
        quantity: 1,
        value: component.value,
        footprint: component.footprint,
        libReference: component.libReference,
        description: component.description,
        manufacturer: component.manufacturer,
        partNumber: component.partNumber,
      }
      const key = JSON.stringify([line.value, line.footprint, line.libReference, line.partNumber])
      const same = lines.get(key)
      if (same) {
        same.designators.push(component.designator)
        same.quantity++
      } else lines.set(key, line)
    }
    return [...lines.values()].sort((a, b) => natural(a.designators[0]!, b.designators[0]!))
  }

  private loadPcb(index: number) {
    const path = this.pcbPaths[index]
    if (!path) throw new RangeError('This project has no such PCB file')
    let pcb = this.pcbs.get(index)
    if (!pcb) {
      pcb = this.read(path).then((bytes) => {
        const { document } = parseAltiumFile(bytes)
        if (!(document instanceof AltiumBinaryPcbDoc) && !(document instanceof AltiumPcbDoc)) {
          throw new Error(`${baseName(path)} is not a PCB file`)
        }
        return { doc: document, model: readPcb(document, path) }
      })
      pcb.catch(() => this.pcbs.delete(index))
      this.pcbs.set(index, pcb)
    }
    return pcb
  }

  async pcb(index: number): Promise<PcbModel> {
    return (await this.loadPcb(index)).model
  }

  async pcbDocument(index: number): Promise<PcbDocument> {
    return (await this.loadPcb(index)).doc
  }

  async pcbSvg(index: number, options?: PcbRenderOptions): Promise<string> {
    const { doc, model } = await this.loadPcb(index)
    return renderPcb(doc, model, this.file?.source, options)
  }
}

function mergeComponents(sheets: Sheet[], nets: Net[]): Component[] {
  const netOf = new Map<string, string>()
  for (const net of nets) for (const pin of net.pins) netOf.set(`${pin.designator}\0${pin.pin}`, net.name)
  const merged = new Map<string, Component>()
  sheets.forEach((sheet, index) => {
    for (const part of sheet.components) {
      let component = merged.get(part.designator)
      if (!component) {
        component = {
          designator: part.designator,
          comment: part.comment,
          value: valueOf(part),
          description: part.description,
          footprint: part.footprint,
          libReference: part.libReference,
          manufacturer: firstOf(part.parameters, MANUFACTURER),
          partNumber: firstOf(part.parameters, PART_NUMBER),
          parameters: part.parameters,
          pins: [],
          places: [],
        }
        merged.set(part.designator, component)
      }
      component.places.push({ sheet: index, label: part.label, box: part.box })
      for (const pin of part.pins) {
        if (component.pins.some((known) => known.number === pin.number)) continue
        component.pins.push({
          number: pin.number,
          name: pin.name,
          electrical: pin.electrical,
          net: netOf.get(`${part.designator}\0${pin.number}`) ?? '',
        })
      }
    }
  })
  for (const component of merged.values()) component.pins.sort((a, b) => natural(a.number, b.number))
  return [...merged.values()].sort((a, b) => natural(a.designator, b.designator))
}

// Libraries disagree on what these parameters are called.
const MANUFACTURER = ['Manufacturer', 'Manufacturer 1', 'Manufacturer Name', 'Mfr', 'Mfg']
const PART_NUMBER = [
  'Manufacturer Part Number',
  'Manufacturer Part Number 1',
  'Manufacturer Part',
  'Part Number',
  'PartNumber',
  'MPN',
  'Mfr Part Number',
  'Mfr PN',
]

function firstOf(parameters: Record<string, string>, names: string[]): string {
  const find = lookupIn(parameters)
  for (const name of names) {
    const value = find(name)
    if (value && value !== '*') return value
  }
  return ''
}

function valueOf(part: SheetComponent): string {
  const value = lookupIn(part.parameters)('Value')
  if (value && value !== '*') return value
  return part.comment && part.comment !== '*' ? part.comment : part.libReference
}

function limitations(sheets: Sheet[]): string[] {
  const warnings: string[] = []
  const uses = new Map<string, number>()
  for (const sheet of sheets) {
    for (const symbol of sheet.symbols) {
      const file = baseName(symbol.fileName).toUpperCase()
      uses.set(file, (uses.get(file) ?? 0) + 1)
      if (/^repeat\s*\(/i.test(symbol.name)) uses.set(file, 2)
    }
  }
  const repeated = [...uses].filter(([file, count]) => file && count > 1).map(([file]) => file)
  if (repeated.length) {
    warnings.push(`Multi-channel design (${repeated.join(', ')}): the netlist covers only one channel of each repeated sheet.`)
  }
  if (sheets.some((sheet) => sheet.harness.connectors.length > 0)) {
    warnings.push('This project uses signal harnesses: connections that run through a harness between sheets are missing.')
  }
  return warnings
}
