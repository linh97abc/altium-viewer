import { emSize } from '../font-size.ts'
import { CHARS, WIDTHS } from './font-widths.ts'

export interface Font {
  family: string
  /** As Altium gives it: the height of a line. */
  size: number
  bold: boolean
  italic: boolean
}

export type MeasureText = (text: string, font: Font) => { width: number; height: number }

const tables = Object.fromEntries(
  Object.entries(WIDTHS).map(([style, widths]) => {
    const values = widths.split(' ')
    return [style, new Map([...CHARS].map((char, i) => [char, Number(values[i]) / 1000]))]
  }),
) as Record<keyof typeof WIDTHS, Map<string, number>>

function tableFor({ family, bold, italic }: Font) {
  // Arial Italic is as wide as Arial.
  if (!/times|serif|roman|georgia|cambria/i.test(family) || /sans/i.test(family)) return bold ? tables.sansBold : tables.sans
  if (italic) return bold ? tables.serifBoldItalic : tables.serifItalic
  return bold ? tables.serifBold : tables.serif
}

/** Size of a text in sheet units. The height is that of the box from the baseline to the top of the capitals, about one em. */
export const measureText: MeasureText = (text, font) => {
  const em = emSize(font.family, font.size)
  if (/courier|consolas|mono/i.test(font.family)) return { width: text.length * 0.6 * em, height: em }
  const table = tableFor(font)
  let width = 0
  for (const char of text) {
    // Letters with accents are as wide as without.
    width += table.get(char) ?? table.get(char.normalize('NFD')[0]!.replace('Đ', 'D').replace('đ', 'd')) ?? 0.55
  }
  return { width: width * em, height: em }
}
