import { readdir, readFile, stat } from 'node:fs/promises'
import { basename, extname, join, resolve } from 'node:path'
import { AltiumProject } from '../core/project.ts'

const OPENABLE = new Set(['.prjpcb', '.schdoc', '.pcbdoc'])
const SKIP = new Set(['node_modules', 'target', '__Previews', 'History'])

const readBytes = async (path: string) => new Uint8Array(await readFile(path))

/** Altium writes paths with Windows casing; find the file as it is spelled on this disk. */
async function readIgnoringCase(path: string): Promise<Uint8Array> {
  try {
    return await readBytes(path)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    let found = ''
    for (const part of resolve(path).split(/[\\/]/)) {
      if (!found) {
        found = part || '/'
        continue
      }
      const entries = await readdir(found).catch(() => [] as string[])
      const match = entries.find((e) => e === part) ?? entries.find((e) => e.toLowerCase() === part.toLowerCase())
      if (!match) throw new Error(`không tìm thấy file ${path}`)
      found = join(found, match)
    }
    return readBytes(found)
  }
}

export async function findProjects(root: string, maxDepth = 6, limit = 200): Promise<string[]> {
  const found: string[] = []
  let level = [resolve(root)]
  for (let depth = 0; depth <= maxDepth && level.length && found.length < limit; depth++) {
    const next: string[] = []
    for (const folder of level) {
      const entries = await readdir(folder, { withFileTypes: true }).catch(() => [])
      for (const entry of entries) {
        const path = join(folder, entry.name)
        if (entry.isDirectory()) {
          if (!entry.name.startsWith('.') && !SKIP.has(entry.name)) next.push(path)
        } else if (/\.prjpcb$/i.test(entry.name)) found.push(path)
      }
    }
    level = next
  }
  return found.slice(0, limit).sort()
}

export class ProjectStore {
  private readonly cache = new Map<string, { stamp: string; project: AltiumProject }>()
  private readonly fallback: string | undefined

  constructor(fallback?: string) {
    this.fallback = fallback
  }

  async open(requested?: string): Promise<AltiumProject> {
    const path = await this.locate(requested)
    const cached = this.cache.get(path)
    if (cached && cached.stamp === (await stampOf(cached.project))) return cached.project
    const project = await AltiumProject.open(path, readIgnoringCase)
    this.cache.delete(path)
    this.cache.set(path, { stamp: await stampOf(project), project })
    // Boards are large; keep only the few projects in active use.
    if (this.cache.size > 3) this.cache.delete(this.cache.keys().next().value!)
    return project
  }

  private async locate(requested?: string): Promise<string> {
    const target = resolve(requested || this.fallback || '.')
    const info = await stat(target).catch(() => {
      throw new Error(`Path does not exist: ${target}`)
    })
    if (!info.isDirectory()) {
      if (!OPENABLE.has(extname(target).toLowerCase())) {
        throw new Error(`${basename(target)} is not a .PrjPcb, .SchDoc or .PcbDoc file`)
      }
      return target
    }
    const projects = await findProjects(target)
    if (projects.length === 1) return projects[0]!
    throw new Error(
      projects.length
        ? `Several projects under ${target}; pass one as "project":\n${projects.join('\n')}`
        : `No .PrjPcb under ${target}; pass its path as "project"`,
    )
  }
}

async function stampOf(project: AltiumProject): Promise<string> {
  const paths = [project.path, ...project.sheets.map((s) => s.path), ...project.pcbPaths]
  const stamps = await Promise.all(
    paths.map((path) =>
      stat(path).then(
        (s) => `${s.mtimeMs}:${s.size}`,
        () => '-',
      ),
    ),
  )
  return stamps.join('|')
}
