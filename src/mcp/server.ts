import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js'
import { z } from 'zod'
import { countRules, type Issue, SEVERITIES } from '../core/checks/issue.ts'
import { type Box, growBox, unionBox } from '../core/geometry.ts'
import { composeSvg, focusBox, sheetOverlay, sheetX, sheetY, svgBody } from '../core/highlight.ts'
import type { Net } from '../core/netlist.ts'
import { defaultLayersOf } from '../core/pcb-model.ts'
import type { AltiumProject, Component } from '../core/project.ts'
import { renderPng } from './png.ts'
import { findProjects, ProjectStore } from './store.ts'

const store = new ProjectStore(process.argv[2] ?? process.env.ALTIUM_PROJECT)
const server = new McpServer(
  { name: 'altium-viewer', version: '0.2.0' },
  {
    instructions:
      'Read-only access to Altium Designer projects (.PrjPcb, .SchDoc, .PcbDoc); Altium itself is not needed. ' +
      'Start with project_info. Use get_component / get_net / search for connectivity: they are exact, a picture is not. ' +
      'Use view_schematic / view_pcb to look at the drawing; focus on a component or net to get a readable close-up. ' +
      'check_schematic and check_hierarchy review the drawing and the sheet hierarchy; they do not replace the ERC of Altium. ' +
      'Relay any "warnings" to the user, they mark connections that may be missing.',
  },
)

const projectArg = z
  .string()
  .optional()
  .describe('Path of the .PrjPcb (or a folder holding exactly one). Defaults to the configured project or the working directory.')
const readOnly = { readOnlyHint: true, openWorldHint: false }

const json = (value: unknown): CallToolResult => ({ content: [{ type: 'text', text: JSON.stringify(value, null, 1) }] })

/** Report failures to the model as text it can act on. */
const guard =
  <A>(run: (args: A) => Promise<CallToolResult>) =>
  async (args: A): Promise<CallToolResult> => {
    try {
      return await run(args)
    } catch (error) {
      return { isError: true, content: [{ type: 'text', text: error instanceof Error ? error.message : String(error) }] }
    }
  }

const page = <T>(items: T[], offset: number, limit: number) => ({
  total: items.length,
  ...(offset + limit < items.length ? { next_offset: offset + limit } : {}),
  items: items.slice(offset, offset + limit),
})
const paging = {
  offset: z.number().int().min(0).default(0),
  limit: z.number().int().min(1).max(500).default(100),
}

function findSheet(project: AltiumProject, name: string): number {
  const key = name.trim().toLowerCase().replace(/\.schdoc$/, '')
  const byName = project.sheets.findIndex((s) => s.name.toLowerCase() === key)
  if (byName >= 0) return byName
  const byNumber = Number(key)
  if (Number.isInteger(byNumber) && project.sheets[byNumber - 1]) return byNumber - 1
  throw new Error(`No sheet "${name}". Sheets: ${project.sheets.map((s) => s.name).join(', ')}`)
}

function needComponent(project: AltiumProject, designator: string): Component {
  const component = project.component(designator)
  if (component) return component
  const prefix = designator.replace(/\d.*$/, '').toUpperCase()
  const similar = project.components.filter((c) => c.designator.toUpperCase().startsWith(prefix)).slice(0, 30)
  throw new Error(`No component "${designator}". Similar: ${similar.map((c) => c.designator).join(', ') || 'none'}`)
}

function needNets(project: AltiumProject, name: string): Net[] {
  const nets = project.netsNamed(name)
  if (nets.length) return nets
  const similar = project.nets.filter((net) => net.name.toUpperCase().includes(name.toUpperCase())).slice(0, 30)
  throw new Error(`No net "${name}". Similar: ${similar.map((net) => net.name).join(', ') || 'none'}`)
}

const componentBrief = (project: AltiumProject, c: Component) => ({
  designator: c.designator,
  value: c.value,
  footprint: c.footprint,
  description: c.description,
  sheet: [...new Set(c.places.map((p) => project.sheets[p.sheet]!.name))].join(', '),
})

const describeNet = (project: AltiumProject, net: Net) => ({
  name: net.name,
  ...(net.aliases.some((a) => a !== net.name) ? { also_named: net.aliases.filter((a) => a !== net.name) } : {}),
  sheets: net.geometry.map((g) => project.sheets[g.sheet]!.name),
  pins: net.pins.map((pin) => ({
    pin: `${pin.designator}.${pin.pin}`,
    name: pin.pinName,
    type: pin.electrical,
    value: project.component(pin.designator)?.value,
  })),
})

server.registerTool(
  'list_projects',
  {
    description: 'Find Altium projects (.PrjPcb) below a folder.',
    inputSchema: { root: z.string().default('.').describe('Folder to search') },
    annotations: readOnly,
  },
  guard(async ({ root }) => json(await findProjects(root))),
)

server.registerTool(
  'project_info',
  {
    description: 'Overview of a project: sheets, PCB files, parameters, variants, component and net counts, warnings.',
    inputSchema: { project: projectArg },
    annotations: readOnly,
  },
  guard(async ({ project }) => {
    const { sheets, ...info } = (await store.open(project)).info()
    return json({ ...info, sheets: sheets.map(({ name, components }, i) => ({ number: i + 1, name, components })) })
  }),
)

server.registerTool(
  'search',
  {
    description: 'Case-insensitive text search over components (designator, value, footprint, description, parameters) and nets.',
    inputSchema: { project: projectArg, query: z.string().min(1), ...paging },
    annotations: readOnly,
  },
  guard(async ({ project: path, query, offset, limit }) => {
    const project = await store.open(path)
    const key = query.toLowerCase()
    const components = project.components.filter((c) =>
      [c.designator, c.value, c.footprint, c.description, c.libReference, ...Object.values(c.parameters)].some((field) =>
        field.toLowerCase().includes(key),
      ),
    )
    const nets = project.nets.filter((net) => [net.name, ...net.aliases].some((name) => name.toLowerCase().includes(key)))
    return json({
      components: page(components.map((c) => componentBrief(project, c)), offset, limit),
      nets: page(nets.map((net) => ({ name: net.name, pins: net.pins.length })), offset, limit),
    })
  }),
)

server.registerTool(
  'get_component',
  {
    description: 'One component: parameters, and every pin with its net and what else is on that net.',
    inputSchema: { project: projectArg, designator: z.string().describe('e.g. U2') },
    annotations: readOnly,
  },
  guard(async ({ project: path, designator }) => {
    const project = await store.open(path)
    const component = needComponent(project, designator)
    const netOf = new Map(
      project.nets.flatMap((net) =>
        net.pins.filter((p) => p.designator === component.designator).map((p) => [p.pin, net] as const),
      ),
    )
    const hiddenParameters = /^(PinUniqueId|ComponentLink\d.*)$/i
    return json({
      ...componentBrief(project, component),
      library_reference: component.libReference,
      parameters: Object.fromEntries(
        Object.entries(component.parameters).filter(([name, value]) => value && value !== '*' && !hiddenParameters.test(name)),
      ),
      pins: component.pins.map((pin) => {
        const others = (netOf.get(pin.number)?.pins ?? []).filter(
          (p) => p.designator !== component.designator || p.pin !== pin.number,
        )
        return {
          number: pin.number,
          name: pin.name,
          type: pin.electrical,
          net: pin.net || null,
          connects_to: others.slice(0, 12).map((p) => `${p.designator}.${p.pin}`),
          ...(others.length > 12 ? { and_more: others.length - 12 } : {}),
        }
      }),
    })
  }),
)

server.registerTool(
  'get_net',
  {
    description: 'Every pin on a net, across all sheets. Accepts the net name or any label, port or power port on it.',
    inputSchema: { project: projectArg, net: z.string() },
    annotations: readOnly,
  },
  guard(async ({ project: path, net }) => {
    const project = await store.open(path)
    return json(needNets(project, net).map((found) => describeNet(project, found)))
  }),
)

server.registerTool(
  'get_sheet',
  {
    description: 'Contents of one schematic sheet as data: components, ports, sheet symbols and the free text on it.',
    inputSchema: { project: projectArg, sheet: z.string().describe('Sheet name or number') },
    annotations: readOnly,
  },
  guard(async ({ project: path, sheet: name }) => {
    const project = await store.open(path)
    const index = findSheet(project, name)
    const sheet = project.sheets[index]!
    return json({
      name: sheet.name,
      size: { width: sheet.width, height: sheet.height },
      components: project.components
        .filter((c) => c.places.some((p) => p.sheet === index))
        .map((c) => `${c.designator}: ${c.value}`),
      ports: sheet.ports.map((p) => `${p.name} (${p.io})`),
      power: [...new Set(sheet.powerPorts.map((p) => p.name))],
      sheet_symbols: sheet.symbols.map((s) => ({ name: s.name, file: s.fileName, entries: s.entries.map((e) => e.name) })),
      texts: sheet.texts,
    })
  }),
)

server.registerTool(
  'get_bom',
  {
    description: 'Bill of materials grouped by identical part. With a variant, parts not fitted in it are left out.',
    inputSchema: { project: projectArg, variant: z.string().optional(), ...paging },
    annotations: readOnly,
  },
  guard(async ({ project: path, variant, offset, limit }) =>
    json(page((await store.open(path)).bom(variant), offset, limit)),
  ),
)

const describeIssues = (project: AltiumProject, issues: Issue[], offset: number, limit: number) => ({
  counts: countRules(issues),
  ...page(
    issues.map(({ sheet, ...issue }) => ({ ...issue, sheet: sheet === undefined ? undefined : project.sheets[sheet]!.name })),
    offset,
    limit,
  ),
})
const severityArg = (least: Issue['severity']) =>
  z.enum(SEVERITIES).default(least).describe('Leave out what is less severe than this')
const atLeast = (issues: Issue[], severity: Issue['severity']) =>
  issues.filter((issue) => SEVERITIES.indexOf(issue.severity) <= SEVERITIES.indexOf(severity))

server.registerTool(
  'check_schematic',
  {
    description:
      'Drafting problems on the saved sheets. Warnings may be missing connections: net labels that touch nothing, wire ends that go nowhere. ' +
      'The rest (info) is about reading the drawing: labels off the wire end, text overlaps, wires through parts, slanted wires. ' +
      '"at" is in sheet units, as the region of view_schematic; positions in "fix" are in mil or mm, as in Altium. ' +
      'Text widths are close to those of Altium, not exact: look at an overlap before you report it.',
    inputSchema: {
      project: projectArg,
      sheet: z.string().optional().describe('Sheet name or number; default is all sheets'),
      rules: z.array(z.string()).optional().describe('Only these rules, named as in "counts"'),
      min_severity: severityArg('info'),
      ...paging,
    },
    annotations: readOnly,
  },
  guard(async ({ project: path, sheet, rules, min_severity, offset, limit }) => {
    const project = await store.open(path)
    const sheets = sheet ? [findSheet(project, sheet)] : [...project.sheets.keys()]
    const issues = atLeast(sheets.flatMap((index) => project.checkSheet(index)), min_severity)
    const wanted = rules ? issues.filter((issue) => rules.includes(issue.rule)) : issues
    // The most important first, whichever sheet they are on.
    wanted.sort((a, b) => SEVERITIES.indexOf(a.severity) - SEVERITIES.indexOf(b.severity))
    return json(describeIssues(project, wanted, offset, limit))
  }),
)

server.registerTool(
  'check_hierarchy',
  {
    description:
      'Whether the sheet symbols of a project match their child sheets: missing sheets, entries without a port and ports without an entry ' +
      '(with the probable counterpart), I/O types, entries without a wire, and types of signal harnesses. ' +
      'Finds nothing in a flat project, which has no sheet symbols. "at" is in sheet units, as the region of view_schematic.',
    inputSchema: { project: projectArg, min_severity: severityArg('warning'), ...paging },
    annotations: readOnly,
  },
  guard(async ({ project: path, min_severity, offset, limit }) => {
    const project = await store.open(path)
    if (!project.file) throw new Error('A single sheet has no hierarchy: give the .PrjPcb')
    return json({
      net_scope: project.scope,
      ...(project.scope === 'hierarchical'
        ? {}
        : { note: 'In this scope ports connect by name across all sheets, so entries and ports that do not match may do no harm.' }),
      sheet_symbols: project.sheets.reduce((count, sheet) => count + sheet.symbols.length, 0),
      ...describeIssues(project, atLeast(await project.checkHierarchy(), min_severity), offset, limit),
    })
  }),
)

const sizeArg = z.number().int().min(400).max(3000).default(1568).describe('Longest side of the image in pixels')

server.registerTool(
  'view_schematic',
  {
    description:
      'Picture of a schematic sheet. Give component and/or net to highlight them and zoom in on them; ' +
      'without a sheet the first one that shows them is used. A full A3 sheet is hard to read: prefer a focus or a region.',
    inputSchema: {
      project: projectArg,
      sheet: z.string().optional().describe('Sheet name or number'),
      component: z.string().optional(),
      net: z.string().optional(),
      zoom: z.boolean().default(true).describe('Crop to the focused items; false shows the whole sheet with them highlighted'),
      region: z
        .object({ x: z.number(), y: z.number(), width: z.number().positive(), height: z.number().positive() })
        .optional()
        .describe('Area in sheet units, origin at the bottom left; sizes come from get_sheet'),
      size: sizeArg,
    },
    annotations: readOnly,
  },
  guard(async ({ project: path, sheet: name, component, net, zoom, region, size }) => {
    const project = await store.open(path)
    const focus = {
      components: component ? [needComponent(project, component)] : [],
      nets: net ? needNets(project, net) : [],
    }
    const places = [
      ...focus.components.flatMap((c) => c.places.map((p) => p.sheet)),
      ...focus.nets.flatMap((found) => found.geometry.map((g) => g.sheet)),
    ]
    if (!name && !places.length && project.sheets.length > 1) {
      throw new Error(`Which sheet? ${project.sheets.map((s) => s.name).join(', ')}`)
    }
    const index = name ? findSheet(project, name) : (places[0] ?? 0)
    const sheet = project.sheets[index]
    if (!sheet) throw new Error('This project has no schematic sheet')

    let area: Box | undefined
    if (region) {
      area = { minX: region.x, minY: region.y, maxX: region.x + region.width, maxY: region.y + region.height }
    } else if (zoom) {
      const box = focusBox(index, focus)
      if (box) area = withContext(box, 420, 300, { minX: 0, minY: 0, maxX: sheet.width, maxY: sheet.height })
    }
    const crop = area && {
      minX: sheetX(area.minX),
      maxX: sheetX(area.maxX),
      minY: sheetY(sheet, area.maxY),
      maxY: sheetY(sheet, area.minY),
    }
    const svg = composeSvg(project.sheetSvg(index), { overlay: sheetOverlay(sheet, index, focus), crop, longestSide: size })
    const elsewhere = [...new Set(places)].filter((i) => i !== index).map((i) => project.sheets[i]!.name)
    const shown = area
      ? `, region x=${Math.round(area.minX)} y=${Math.round(area.minY)} w=${Math.round(area.maxX - area.minX)} h=${Math.round(area.maxY - area.minY)}`
      : ''
    return picture(
      svg,
      `Sheet "${sheet.name}" (${sheet.width}x${sheet.height})${shown}.${elsewhere.length ? ` Also on: ${elsewhere.join(', ')}.` : ''}`,
    )
  }),
)

server.registerTool(
  'pcb_info',
  {
    description: 'PCB overview: board size, layers, component counts per side. With a component, its placement and pad nets.',
    inputSchema: {
      project: projectArg,
      pcb: z.number().int().min(1).default(1).describe('Which PCB file, when the project has several'),
      component: z.string().optional(),
    },
    annotations: readOnly,
  },
  guard(async ({ project: path, pcb: number, component }) => {
    const project = await store.open(path)
    const pcb = await project.pcb(number - 1)
    const mm = (value: number) => Number((value * 0.0254).toFixed(3))
    if (component) {
      const found = pcb.components.find((c) => c.designator.toUpperCase() === component.trim().toUpperCase())
      if (!found) throw new Error(`"${component}" is not placed on ${pcb.fileName}`)
      return json({
        designator: found.designator,
        footprint: found.footprint,
        side: found.side,
        x_mm: mm(found.x - pcb.board.minX),
        y_mm: mm(found.y - pcb.board.minY),
        rotation: found.rotation,
        pads: pcb.pads
          .filter((p) => p.component === found.index)
          .map((p) => ({ number: p.number, net: pcb.nets[p.net] ?? null })),
      })
    }
    return json({
      file: pcb.fileName,
      files: project.pcbPaths.length,
      size_mm: { width: mm(pcb.board.maxX - pcb.board.minX), height: mm(pcb.board.maxY - pcb.board.minY) },
      layers: pcb.layers,
      components: {
        top: pcb.components.filter((c) => c.side === 'top').length,
        bottom: pcb.components.filter((c) => c.side === 'bottom').length,
      },
      nets: pcb.nets.length,
      vias: pcb.vias.length,
    })
  }),
)

server.registerTool(
  'view_pcb',
  {
    description:
      'Picture of the PCB, seen from the top (the bottom side is not mirrored). ' +
      'Give component and/or net to highlight them against a dimmed board and zoom in.',
    inputSchema: {
      project: projectArg,
      pcb: z.number().int().min(1).default(1),
      layers: z.array(z.string()).optional().describe('Layer ids from pcb_info; default is copper and overlay'),
      side: z.enum(['top', 'bottom']).default('top').describe('Which side is drawn in front'),
      component: z.string().optional(),
      net: z.string().optional(),
      zoom: z.boolean().default(true),
      size: sizeArg,
    },
    annotations: readOnly,
  },
  guard(async ({ project: path, pcb: number, layers, side, component, net, zoom, size }) => {
    const project = await store.open(path)
    const index = number - 1
    const pcb = await project.pcb(index)
    const ids = layers?.map((name) => {
      const layer = pcb.layers.find((l) => [l.id, l.name].some((x) => x.toLowerCase() === name.toLowerCase()))
      if (!layer) throw new Error(`No layer "${name}". Layers: ${pcb.layers.map((l) => l.id).join(', ')}`)
      return layer.id
    })
    const shownLayers = ids ?? defaultLayersOf(pcb.layers).filter((id) => !(side === 'top' ? /^BOTTOMOVERLAY$/ : /^TOPOVERLAY$/).test(id))
    const boxes: Box[] = []
    const overlays: string[] = []
    let view: Box | undefined

    const part = component && pcb.components.find((c) => c.designator.toUpperCase() === component.trim().toUpperCase())
    if (component && !part) throw new Error(`"${component}" is not placed on ${pcb.fileName}`)
    if (part) boxes.push(part.box ?? { minX: part.x, minY: part.y, maxX: part.x, maxY: part.y })
    const netIndex = net ? pcb.nets.findIndex((name) => name.toUpperCase() === net.trim().toUpperCase()) : -1
    if (net && netIndex < 0) throw new Error(`No net "${net}" on ${pcb.fileName}`)
    if (netIndex >= 0) {
      for (const pad of pcb.pads) if (pad.net === netIndex) boxes.push(growBox({ minX: pad.x, minY: pad.y, maxX: pad.x, maxY: pad.y }, 20))
      for (const track of pcb.tracks) {
        if (track.net !== netIndex) continue
        boxes.push({
          minX: Math.min(track.from.x, track.to.x),
          maxX: Math.max(track.from.x, track.to.x),
          minY: Math.min(track.from.y, track.to.y),
          maxY: Math.max(track.from.y, track.to.y),
        })
      }
    }
    if (zoom && boxes.length) view = withContext(unionBox(boxes)!, 600, 450, pcb.view)
    const base = await project.pcbSvg(index, { layers: shownLayers, side, view })
    if (part) overlays.push(await project.pcbSvg(index, { layers: shownLayers, side, view, onlyComponents: [part.index] }))
    if (netIndex >= 0) overlays.push(await project.pcbSvg(index, { layers: shownLayers, side, view, onlyNets: [netIndex] }))
    const overlay = overlays.length
      ? `<rect width="100%" height="100%" fill="#000" fill-opacity="0.65"/>${overlays.map(svgBody).join('')}`
      : undefined
    return picture(composeSvg(base, { overlay, longestSide: size }), `${pcb.fileName}, ${side} side in front, layers: ${shownLayers.join(', ')}`)
  }),
)

/** Pad a focus box so its surroundings stay visible, within the page. */
function withContext(box: Box, minWidth: number, minHeight: number, page: Box): Box {
  const pad = Math.max(box.maxX - box.minX, box.maxY - box.minY) * 0.12 + 40
  const grown = growBox(box, pad)
  const extraX = Math.max(0, minWidth - (grown.maxX - grown.minX)) / 2
  const extraY = Math.max(0, minHeight - (grown.maxY - grown.minY)) / 2
  const area = {
    minX: Math.max(grown.minX - extraX, page.minX),
    maxX: Math.min(grown.maxX + extraX, page.maxX),
    minY: Math.max(grown.minY - extraY, page.minY),
    maxY: Math.min(grown.maxY + extraY, page.maxY),
  }
  // Items parked outside the page would otherwise leave nothing to show.
  return area.maxX > area.minX && area.maxY > area.minY ? area : grown
}

async function picture(svg: string, caption: string): Promise<CallToolResult> {
  return {
    content: [
      { type: 'text', text: caption },
      { type: 'image', mimeType: 'image/png', data: (await renderPng(svg)).toString('base64') },
    ],
  }
}

await server.connect(new StdioServerTransport())
