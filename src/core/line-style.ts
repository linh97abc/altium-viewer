import { type AltiumRecord, type AltiumSchDoc, serializeAltiumSheetToSvg } from 'altiumts'

/** Altium's line styles, as dashes and gaps in pen widths: the patterns Windows draws. 0 is solid. */
const PATTERNS: Record<number, number[]> = {
  1: [3, 1],
  2: [1, 1],
  3: [3, 1, 1, 1],
}

/** One drawn shape of the sheet: a single element without children. */
const SHAPE = /<(?:polyline|polygon|line|rect|ellipse|path) data-record="[^"]*" [^>]*\/>/g

/** LineStyle only knows the first three styles; newer files add LineStyleExt, which knows them all. */
const patternOf = (record: AltiumRecord) =>
  PATTERNS[Number(record.getCaseInsensitive('LINESTYLEEXT') ?? record.getCaseInsensitive('LINESTYLE') ?? 0)]

/**
 * altiumts draws every line solid. Its shapes do not tell which record they come from, so each
 * record with a line style is drawn once more on its own, to find the same shape in the sheet.
 */
export function dashLines(svg: string, doc: AltiumSchDoc, margin: number): string {
  const page = doc.records.find((record) => record.recordKind === '31')
  const dashed = new Map<string, string>()
  for (const record of doc.records) {
    const pattern = patternOf(record)
    if (!pattern) continue
    const alone = serializeAltiumSheetToSvg(page ? [page, record] : [record], { margin })
    for (const shape of alone.match(SHAPE) ?? []) {
      const pen = Math.max(Number(/ stroke-width="([\d.]+)"/.exec(shape)?.[1] ?? 1), 1)
      const dashes = pattern.map((length) => Number((length * pen).toFixed(3))).join(' ')
      dashed.set(shape, shape.replace(/\/>$/, ` stroke-dasharray="${dashes}"/>`))
    }
  }
  return dashed.size ? svg.replace(SHAPE, (shape) => dashed.get(shape) ?? shape) : svg
}
