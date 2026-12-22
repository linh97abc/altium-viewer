import { type AltiumPrjPcb, parseAltiumPrjPcb } from 'altiumts'
import type { NetScope } from './netlist.ts'

export interface Variant {
  name: string
  notFitted: string[]
  alternates: Record<string, string>
}

export interface ProjectFile {
  source: AltiumPrjPcb
  documents: string[]
  parameters: Record<string, string>
  variants: Variant[]
  scope: NetScope | 'automatic'
  portsNameNets: boolean
  entriesNameNets: boolean
  powerPortsFirst: boolean
  powerPortsLocal: boolean
}

const SCOPES: Record<string, NetScope | 'automatic'> = {
  '0': 'automatic',
  '1': 'flat',
  '2': 'hierarchical',
  '3': 'global',
  '4': 'hierarchical',
}

export function readProjectFile(bytes: Uint8Array): ProjectFile {
  const source = parseAltiumPrjPcb(decodeText(bytes))
  const project: ProjectFile = {
    source,
    documents: [],
    parameters: {},
    variants: [],
    scope: 'automatic',
    portsNameNets: false,
    entriesNameNets: true,
    powerPortsFirst: false,
    powerPortsLocal: false,
  }
  for (const section of source.sections) {
    const values = new Map(section.entries.map((e) => [e.key.toLowerCase(), e.value]))
    if (/^document\d+$/i.test(section.name)) {
      const path = values.get('documentpath')
      if (path) project.documents.push(path)
    } else if (/^parameter\d+$/i.test(section.name)) {
      const name = values.get('name')
      if (name) project.parameters[name] = values.get('value') ?? ''
    } else if (/^projectvariant\d+$/i.test(section.name)) {
      project.variants.push(readVariant(section.entries))
    } else if (/^design$/i.test(section.name)) {
      project.scope = SCOPES[values.get('hierarchymode') ?? '0'] ?? 'automatic'
      project.powerPortsLocal = values.get('hierarchymode') === '4'
      project.portsNameNets = values.get('allowportnetnames') === '1'
      project.entriesNameNets = values.get('allowsheetentrynetnames') !== '0'
      project.powerPortsFirst = values.get('powerportnamestakepriority') === '1'
    }
  }
  return project
}

function readVariant(entries: { key: string; value: string }[]): Variant {
  const variant: Variant = { name: '', notFitted: [], alternates: {} }
  for (const { key, value } of entries) {
    if (/^description$/i.test(key)) variant.name = value
    if (!/^variation\d+$/i.test(key)) continue
    const fields = new Map(
      value.split('|').map((field) => {
        const at = field.indexOf('=')
        return [field.slice(0, at).toLowerCase(), field.slice(at + 1)]
      }),
    )
    const designator = fields.get('designator')
    if (!designator) continue
    if (fields.get('kind') === '1') variant.notFitted.push(designator)
    else if (fields.get('alternatepart')) variant.alternates[designator] = fields.get('alternatepart')!
  }
  return variant
}

function decodeText(bytes: Uint8Array): string {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } catch {
    return new TextDecoder('windows-1252').decode(bytes)
  }
}
