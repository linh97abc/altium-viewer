export interface Pt {
  x: number
  y: number
}

export interface Box {
  minX: number
  minY: number
  maxX: number
  maxY: number
}

/** Margin drawn around the paper; SVG x = x + margin, SVG y = height - y + margin. */
export const SHEET_MARGIN = 20

/** Schematic coordinates carry at most 5 decimals; anything closer is the same point. */
export const EPS = 1e-3

export const samePoint = (a: Pt, b: Pt) => Math.abs(a.x - b.x) < EPS && Math.abs(a.y - b.y) < EPS

export function pointOnSegment(p: Pt, a: Pt, b: Pt): boolean {
  if (
    p.x < Math.min(a.x, b.x) - EPS ||
    p.x > Math.max(a.x, b.x) + EPS ||
    p.y < Math.min(a.y, b.y) - EPS ||
    p.y > Math.max(a.y, b.y) + EPS
  )
    return false
  const length = Math.hypot(b.x - a.x, b.y - a.y)
  if (length < EPS) return samePoint(p, a)
  return Math.abs((b.x - a.x) * (p.y - a.y) - (b.y - a.y) * (p.x - a.x)) / length < EPS
}

export function boxOf(points: Iterable<Pt>): Box | undefined {
  let box: Box | undefined
  for (const { x, y } of points) {
    if (!box) box = { minX: x, minY: y, maxX: x, maxY: y }
    else {
      if (x < box.minX) box.minX = x
      if (x > box.maxX) box.maxX = x
      if (y < box.minY) box.minY = y
      if (y > box.maxY) box.maxY = y
    }
  }
  return box
}

export const boxCorners = (box: Box): Pt[] => [
  { x: box.minX, y: box.minY },
  { x: box.maxX, y: box.maxY },
]

export const unionBox = (boxes: Iterable<Box>): Box | undefined => boxOf([...boxes].flatMap(boxCorners))

export const growBox = (box: Box, by: number): Box => ({
  minX: box.minX - by,
  minY: box.minY - by,
  maxX: box.maxX + by,
  maxY: box.maxY + by,
})

export class DisjointSet {
  private parent: number[] = []

  add(): number {
    this.parent.push(this.parent.length)
    return this.parent.length - 1
  }

  find(i: number): number {
    let root = i
    while (this.parent[root] !== root) root = this.parent[root]!
    while (this.parent[i] !== root) {
      const next = this.parent[i]!
      this.parent[i] = root
      i = next
    }
    return root
  }

  union(a: number, b: number): void {
    this.parent[this.find(a)] = this.find(b)
  }
}
