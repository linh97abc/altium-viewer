/**
 * Compares the entries of every sheet symbol with the ports of its child sheet, and the types of the
 * signal harnesses. Ported from altium-mcp, see issue.ts.
 */
import { boxOf, DisjointSet, type Pt } from '../geometry.ts'
import { baseName, resolvePath } from '../paths.ts'
import type { Sheet, SheetEntry, SheetPort, SheetSymbol } from '../sheet.ts'
import { type HierarchyRule, type Issue, SEVERITIES, type Severity } from './issue.ts'
import { similarity } from './similar.ts'

/** Reads a sheet that is not in the project; undefined when there is none. */
export type LoadSheet = (path: string) => Promise<Sheet | undefined>

interface Link {
  parent: Sheet
  symbol: SheetSymbol
  child: Sheet
}

/** Of 10 mil; metric sheets are off by some rounding. */
const TOLERANCE = 0.06

const key = (name: string) => name.trim().toLowerCase()
/** Without case, spaces and separators. */
const loose = (name: string) => key(name).replace(/[^0-9a-z]/g, '')
/** `Repeat(X)` is an entry for the port X of every channel. */
const plain = (name: string) => /^\s*repeat\((.*)\)\s*$/i.exec(name)?.[1]?.trim() ?? name
const fileKey = (path: string) => baseName(path).replace(/\.schdoc$/i, '').toLowerCase()
const folderOf = (path: string) => path.slice(0, -baseName(path).length).toLowerCase()
const near = (a: Pt, b: Pt) => Math.abs(a.x - b.x) <= TOLERANCE && Math.abs(a.y - b.y) <= TOLERANCE
const unique = (items: string[]) => [...new Set(items)].sort()
const same = (a: string[], b: string[]) => unique(a).join('\0') === unique(b).join('\0')
const typeName = (type: string) => (type ? `harness type "${type}"` : 'no harness')

/** As Map.groupBy, which Node.js 20 does not have. */
function groupBy<T, K>(items: T[], keyOf: (item: T) => K): Map<K, T[]> {
  const groups = new Map<K, T[]>()
  for (const item of items) {
    const group = groups.get(keyOf(item))
    if (group) group.push(item)
    else groups.set(keyOf(item), [item])
  }
  return groups
}

function touches(p: Pt, line: Pt[]): boolean {
  return line.some((b, i) => {
    const a = line[Math.max(i - 1, 0)]!
    const box = boxOf([a, b])!
    if (p.x < box.minX - TOLERANCE || p.x > box.maxX + TOLERANCE) return false
    if (p.y < box.minY - TOLERANCE || p.y > box.maxY + TOLERANCE) return false
    const length = Math.hypot(b.x - a.x, b.y - a.y)
    return length < 1e-9 || Math.abs((b.x - a.x) * (p.y - a.y) - (b.y - a.y) * (p.x - a.x)) / length <= TOLERANCE
  })
}

class Checker {
  readonly issues: Issue[] = []
  private readonly links: Link[] = []
  private readonly loaded = new Map<string, Sheet | undefined>()
  private readonly project: string
  private readonly sheets: Sheet[]
  private readonly load: LoadSheet

  constructor(project: string, sheets: Sheet[], load: LoadSheet) {
    this.project = project
    this.sheets = sheets
    this.load = load
    for (const sheet of sheets) this.loaded.set(sheet.path.toLowerCase(), sheet)
  }

  async run(): Promise<Issue[]> {
    let symbols = 0
    // Sheets that are found on the way have symbols too, but Altium does not see those.
    for (const sheet of this.sheets) {
      for (const symbol of sheet.symbols) {
        symbols++
        await this.findChildren(sheet, symbol)
      }
    }
    for (const link of this.links) this.compare(link)
    for (const sheet of this.sheets) {
      this.checkEntriesConnected(sheet)
      this.checkSignalHarnesses(sheet)
    }
    if (symbols) this.checkRoots()
    this.checkHarnessTypes()
    return this.issues.sort(
      (a, b) =>
        SEVERITIES.indexOf(a.severity) - SEVERITIES.indexOf(b.severity) ||
        (a.rule < b.rule ? -1 : a.rule > b.rule ? 1 : 0) ||
        (a.sheet ?? -1) - (b.sheet ?? -1),
    )
  }

  private add(severity: Severity, rule: HierarchyRule, sheet: Sheet | undefined, at: Pt | undefined, message: string, fix?: string) {
    this.issues.push({ rule, severity, message, fix, sheet: sheet && this.sheets.indexOf(sheet), at })
  }

  private async open(path: string): Promise<Sheet | undefined> {
    const id = path.toLowerCase()
    if (!this.loaded.has(id)) this.loaded.set(id, await this.load(path))
    return this.loaded.get(id)
  }

  /** The child sheets of a symbol; several when they are its channels. */
  private async findChildren(parent: Sheet, symbol: SheetSymbol) {
    const at = corner(symbol)
    const files = symbol.fileName.split(';').map((file) => file.trim()).filter(Boolean)
    if (!files.length) {
      this.add('error', 'sheet_symbol_without_file', parent, at, `Sheet symbol ${symbol.name} on ${parent.name} names no child sheet.`)
    }
    for (const file of files) {
      const found = await this.findChild(parent, symbol, /\.schdoc$/i.test(file) ? file : `${file}.SchDoc`)
      const start = `Sheet symbol ${symbol.name} on ${parent.name}`
      if (Array.isArray(found)) {
        const paths = found.map((sheet) => sheet.path).sort().join(', ')
        this.add('warning', 'child_sheet_ambiguous', parent, at, `${start} uses ${file}, and the project has several sheets with that name (${paths}). Its entries were not checked.`)
      } else if (found) {
        this.links.push({ parent, symbol, child: found })
        if (!symbol.managed && !this.sheets.includes(found)) {
          this.add('warning', 'child_not_in_project', parent, at, `${start} uses ${found.fileName}, which is not in the project.`, 'Add the sheet to the project.')
        }
      } else if (symbol.managed) {
        this.add('info', 'device_sheet_not_local', parent, at, `${start} uses the managed sheet ${symbol.managed.item || file}, which Altium fetches from a workspace or device sheet folder. Its entries were not checked.`)
      } else {
        this.add('error', 'child_sheet_missing', parent, at, `${start} uses ${file}, which could not be read from the project or its folder.`)
      }
    }
  }

  /** The child sheet, or all candidates when the name alone does not tell which one is meant. */
  private async findChild(parent: Sheet, symbol: SheetSymbol, file: string): Promise<Sheet | Sheet[] | undefined> {
    const name = baseName(file)
    if (symbol.managed?.revision) {
      // Altium keeps a copy of exactly this revision with the project.
      const copy = await this.open(resolvePath(this.project, `Managed\\Sheets\\${symbol.managed.revision}\\${name}`))
      if (copy) return copy
    }
    if (name !== file) {
      const given = await this.open(resolvePath(parent.path, file))
      if (given) return given
    }
    const named = this.sheets.filter((sheet) => fileKey(sheet.path) === fileKey(file))
    if (named.length > 1) {
      const here = named.filter((sheet) => folderOf(sheet.path) === folderOf(parent.path))
      return here.length === 1 ? here[0] : named
    }
    return named[0] ?? (await this.open(resolvePath(parent.path, file)))
  }

  private compare({ parent, symbol, child }: Link) {
    const report = (severity: Severity, rule: HierarchyRule, at: Pt, message: string, fix?: string) =>
      this.add(severity, rule, parent, at, message, fix)
    const on = `on ${child.name}`
    const of = `of sheet symbol ${symbol.name}`
    const ports = groupBy(child.ports, (port) => key(port.name))
    const free = new Map([...ports].map(([name, group]) => [name, group[0]!]))
    const seen = new Set<string>()
    const unmatched: SheetEntry[] = []
    for (const entry of symbol.entries) {
      const name = plain(entry.name)
      if (seen.has(key(name))) report('warning', 'duplicate_entry', entry.at, `Entry ${entry.name} ${of} is there more than once.`)
      seen.add(key(name))
      const group = ports.get(key(name))
      if (!group) {
        unmatched.push(entry)
        continue
      }
      free.delete(key(name))
      this.compareTypes(entry, group, name, of, on, report)
    }

    const uses = this.links.filter((link) => link.child === child)
    const shared = uses.length > 1
    const power = new Set(child.powerPorts.map((port) => key(port.name)))
    for (const entry of unmatched) {
      const pair = this.counterpart(entry, [...free.values()])
      if (pair) {
        free.delete(key(pair.port.name))
        const names = `entry ${entry.name} ${of}`
        report(
          // A similar name alone is a guess.
          pair.guess ? 'warning' : 'error',
          'probable_pair',
          entry.at,
          `Entry ${entry.name} ${of} and port ${pair.port.name} ${on} do not connect, but probably belong together: ${pair.reason}.`,
          shared
            ? `Rename ${names} to ${pair.port.name}; ${child.name} is used by several sheet symbols.`
            : `Rename port ${pair.port.name} ${on} to ${plain(entry.name)}, or the entry to ${pair.port.name}.`,
        )
      } else if (power.has(key(plain(entry.name)))) {
        report('info', 'entry_matches_power_port', entry.at, `Entry ${entry.name} ${of} has no port ${on}, only a power port of that name. Power ports connect globally unless the net identifier scope is Strict Hierarchical.`)
      } else {
        report('warning', 'entry_without_port', entry.at, `Entry ${entry.name} ${of} has no port ${on}.`, 'Add the port or delete the entry: Design > Synchronize Sheet Entries and Ports.')
      }
    }

    const elsewhere = new Set(
      uses.filter((link) => link.symbol !== symbol).flatMap((link) => link.symbol.entries.map((entry) => key(plain(entry.name)))),
    )
    for (const [name, port] of free) {
      const message = `Port ${port.name} ${on} has no entry on sheet symbol ${symbol.name}`
      const fix = 'Add the entry: Design > Synchronize Sheet Entries and Ports.'
      const count = ports.get(name)!.length
      if (elsewhere.has(name)) {
        report('warning', 'port_without_entry', corner(symbol), `${message}. Another sheet symbol of ${child.name} has one, so the ERC of Altium does not report it.`, fix)
      } else if (count > 1) {
        report('info', 'port_without_entry', corner(symbol), `${message}. It is on that sheet ${count} times, so it may be meant as a local connection.`)
      } else report('warning', 'port_without_entry', corner(symbol), `${message}, so it connects to nothing above.`, fix)
    }
  }

  private compareTypes(
    entry: SheetEntry,
    ports: SheetPort[],
    name: string,
    of: string,
    on: string,
    report: (severity: Severity, rule: HierarchyRule, at: Pt, message: string, fix?: string) => void,
  ) {
    const port = ports[0]!
    if (port.name !== name) {
      report('warning', 'name_case', entry.at, `Entry ${entry.name} ${of} and port ${port.name} ${on} differ in case.`, 'Use the same spelling for both.')
    }
    if (entry.harness !== port.harness) {
      report('error', 'harness_type_mismatch', entry.at, `Entry ${entry.name} ${of} has ${typeName(entry.harness)}, port ${port.name} ${on} has ${typeName(port.harness)}.`)
    }
    // Altium ignores the I/O type of harness entries and ports; an old one may still be in the file.
    if (entry.harness || port.harness) return
    const given = unique(ports.map((each) => each.io).filter((io) => io !== 'unspecified'))
    const own = entry.io === 'unspecified' ? '' : entry.io
    const other = given.find((io) => io !== own)
    if (own && other) {
      report('warning', 'io_mismatch', entry.at, `Entry ${entry.name} ${of} is ${own}, port ${port.name} ${on} is ${other}.`)
    } else if (Boolean(own) !== given.length > 0) {
      report('warning', 'io_unspecified', entry.at, `Entry ${entry.name} ${of} is ${entry.io}, port ${port.name} ${on} is ${given.join(', ') || 'unspecified'}.`)
    }
  }

  /** The port that an entry without one was probably meant for. */
  private counterpart(entry: SheetEntry, ports: SheetPort[]): { port: SheetPort; reason: string; guess?: boolean } | undefined {
    const name = plain(entry.name)
    if (entry.harness) {
      const typed = ports.filter((port) => port.harness === entry.harness)
      if (typed.length === 1) return { port: typed[0]!, reason: `both have harness type "${entry.harness}"` }
    }
    const alike = loose(name) ? ports.filter((port) => loose(port.name) === loose(name)) : []
    if (alike.length === 1) return { port: alike[0]!, reason: 'their names differ only in case or separators' }
    if (name.length < 3) return undefined
    let best: { score: number; port: SheetPort } | undefined
    for (const port of ports) {
      const score = similarity(port.name, name)
      if (score >= 0.8 && (!best || score > best.score || (score === best.score && port.name > best.port.name))) best = { score, port }
    }
    return best && { port: best.port, reason: 'their names are similar', guess: true }
  }

  private checkEntriesConnected(sheet: Sheet) {
    const entries = sheet.symbols.flatMap((symbol) => symbol.entries.map((entry) => ({ symbol, entry })))
    const ends = [
      ...[...sheet.wires, ...sheet.buses, ...sheet.harness.lines].flat(),
      ...sheet.ports.flatMap((port) => port.ends),
      ...sheet.powerPorts.map((port) => port.at),
      ...sheet.components.flatMap((component) => component.pins.map((pin) => pin.tip)),
      ...sheet.noErc,
    ]
    for (const { symbol, entry } of entries) {
      if (ends.some((end) => near(end, entry.at))) continue
      // Two sheet symbols may touch, entry on entry.
      if (entries.some((other) => other.entry !== entry && near(other.entry.at, entry.at))) continue
      this.add('warning', 'entry_unwired', sheet, entry.at, `Entry ${entry.name} of sheet symbol ${symbol.name} on ${sheet.name} has no wire, bus or harness.`)
    }
  }

  private checkSignalHarnesses(sheet: Sheet) {
    const { lines, connectors } = sheet.harness
    const runs = new DisjointSet()
    for (const _ of lines) runs.add()
    lines.forEach((a, i) => {
      lines.slice(0, i).forEach((b, j) => {
        if (a.some((p) => touches(p, b)) || b.some((p) => touches(p, a))) runs.union(i, j)
      })
    })
    for (const run of groupBy(lines, (line) => runs.find(lines.indexOf(line))).values()) {
      const reaches = (...points: Pt[]) => points.some((p) => run.some((line) => touches(p, line)))
      const reached = [
        ...connectors.filter((c) => reaches(c.primary)).map((c) => ({ name: 'a harness connector', type: c.type })),
        ...sheet.ports.filter((port) => reaches(...port.ends)).map((port) => ({ name: `port ${port.name}`, type: port.harness })),
        ...sheet.symbols.flatMap((symbol) =>
          symbol.entries.filter((entry) => reaches(entry.at)).map((entry) => ({ name: `entry ${entry.name} of ${symbol.name}`, type: entry.harness })),
        ),
      ]
      const types = unique(reached.map(({ type }) => type).filter(Boolean))
      const list = reached.map(({ name, type }) => `${name} (${type || 'no type'})`).join(', ')
      const at = run[0]![0]
      if (!types.length) {
        this.add('error', 'signal_harness_untyped', sheet, at, `A signal harness on ${sheet.name} has no type: it reaches ${list || 'nothing'}. Altium reports "Missing harness type on harness".`)
      } else if (types.length > 1) {
        this.add('error', 'signal_harness_type_conflict', sheet, at, `A signal harness on ${sheet.name} joins the types ${types.join(' and ')}: ${list}.`)
      }
    }
  }

  private checkRoots() {
    const children = new Set(this.links.map((link) => link.child))
    for (const sheet of this.sheets) {
      if (children.has(sheet)) continue
      if (!sheet.symbols.length) {
        this.add('info', 'sheet_not_in_hierarchy', sheet, undefined, `${sheet.name} is in the project, but no sheet symbol uses it.`)
      } else if (sheet.ports.length) {
        const names = unique(sheet.ports.map((port) => port.name)).join(', ')
        this.add('info', 'top_sheet_ports', sheet, sheet.ports[0]!.ends[0], `The top sheet ${sheet.name} has ports, which connect to nothing above: ${names}.`)
      }
    }
  }

  private checkHarnessTypes() {
    const all = [...this.loaded.values()].filter((sheet) => sheet !== undefined)
    const typed = all.flatMap((sheet) => sheet.harness.connectors.filter((c) => c.type).map((c) => ({ ...c, sheet })))
    const definitions = groupBy(typed, (connector) => connector.type)
    for (const [type, uses] of definitions) {
      const variants: typeof uses[] = []
      for (const use of uses) {
        const variant = variants.find((each) => same(each[0]!.entries, use.entries))
        if (variant) variant.push(use)
        else variants.push([use])
      }
      const names = (group: typeof uses) => unique(group.map((use) => use.sheet.name)).join(', ')
      if (variants.length > 1) {
        const shared = variants.reduce((rest, [use]) => rest.filter((name) => use!.entries.includes(name)), uses[0]!.entries)
        const list = variants.map((group) => {
          const only = unique(group[0]!.entries.filter((name) => !shared.includes(name)))
          return `${names(group)} (${only.length ? `only there: ${only.join(', ')}` : 'nothing more'})`
        })
        const { sheet, box } = variants[1]![0]!
        this.add('error', 'harness_conflict', this.sheets.includes(sheet) ? sheet : undefined, { x: box.minX, y: box.maxY }, `Harness type "${type}" has different entries on ${list.join(' and ')}.`)
      } else if (new Set(uses.map((use) => use.entries.join('\0'))).size > 1) {
        this.add('info', 'harness_order', undefined, undefined, `Harness type "${type}" has its entries in a different order on ${names(uses)}.`)
      }
    }

    const used = all.flatMap((sheet) => [
      ...sheet.ports.map((port) => ({ type: port.harness, sheet, at: port.ends[0], where: `port ${port.name} on ${sheet.name}` })),
      ...sheet.symbols.flatMap((symbol) =>
        symbol.entries.map((entry) => ({ type: entry.harness, sheet, at: entry.at, where: `entry ${entry.name} of ${symbol.name} on ${sheet.name}` })),
      ),
    ])
    for (const [type, uses] of groupBy(used, (use) => use.type)) {
      if (!type || type === '*' || definitions.has(type)) continue
      const { sheet, at } = uses[0]!
      const list = uses.slice(0, 20).map((use) => use.where).join(', ')
      this.add('error', 'harness_type_undefined', this.sheets.includes(sheet) ? sheet : undefined, at, `Harness type "${type}" is not defined by any harness connector. It is used by ${list}${uses.length > 20 ? ' and others' : ''}.`)
    }
  }
}

const corner = (symbol: SheetSymbol): Pt => ({ x: symbol.box.minX, y: symbol.box.maxY })

export const checkHierarchy = (project: string, sheets: Sheet[], load: LoadSheet): Promise<Issue[]> =>
  new Checker(project, sheets, load).run()
