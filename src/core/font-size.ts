/**
 * Height of a line (Windows ascent + descent) over the em size, from the metrics of each font.
 * Helvetica is what Windows replaces by Arial.
 */
const LINE_HEIGHT: Record<string, number> = {
  arial: 1.117,
  helvetica: 1.117,
  'times new roman': 1.107,
  'courier new': 1.133,
}
const OTHER_FONTS = 1.117

/** The em size of a font whose size is given as Altium does, as a line height. */
export const emSize = (family: string, size: number) => size / (LINE_HEIGHT[family.toLowerCase()] ?? OTHER_FONTS)

/** The attributes altiumts writes for a font of the sheet. Text inside embedded metafiles has another order. */
const SHEET_FONT = /font-family="([^"]*)" font-size="([\d.]+)" font-style=/g

/**
 * Altium font sizes are line heights, as in Windows, while altiumts writes them as the em size
 * SVG expects. That makes all text about 12% too large, so long lines run out of their cells.
 */
export const correctFontSizes = (svg: string) =>
  svg.replace(SHEET_FONT, (_, family: string, size: string) => {
    const em = Number(emSize(family, Number(size)).toFixed(3))
    return `font-family="${family}" font-size="${em}" font-style=`
  })
