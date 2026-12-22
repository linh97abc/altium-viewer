/** Liberation fonts are as wide as Arial and Times New Roman, letter by letter, and may be shipped; those may not. */
import { fileURLToPath } from 'node:url'

// The built server has fonts/ next to it; from source they are in assets/.
const folder = new URL(import.meta.url.endsWith('.ts') ? '../../assets/fonts/' : './fonts/', import.meta.url)

export const fontFiles = ['Sans', 'Serif'].flatMap((family) =>
  ['Regular', 'Bold', 'Italic', 'BoldItalic'].map((style) =>
    fileURLToPath(new URL(`Liberation${family}-${style}.ttf`, folder)),
  ),
)

/** resvg takes any font when a family is missing, so name the stand-in. It does not understand quotes here. */
export const withFallbackFonts = (svg: string) =>
  svg.replace(
    / font-family="(Arial|Helvetica|Times New Roman)(?=[",])/gi,
    (found, family: string) => `${found}, Liberation ${/^times/i.test(family) ? 'Serif' : 'Sans'}`,
  )
