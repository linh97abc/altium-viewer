/**
 * These are as wide as Arial and Times New Roman, letter by letter, and may be shipped; those may not.
 * Viewer Sans is Liberation Sans with one Vietnamese letter repaired, see scripts/make-sans.py.
 */
import { fileURLToPath } from 'node:url'

// The built server has fonts/ next to it; from source they are in assets/.
const folder = new URL(import.meta.url.endsWith('.ts') ? '../../assets/fonts/' : './fonts/', import.meta.url)

export const fontFiles = ['ViewerSans', 'LiberationSerif'].flatMap((family) =>
  ['Regular', 'Bold', 'Italic', 'BoldItalic'].map((style) =>
    fileURLToPath(new URL(`${family}-${style}.ttf`, folder)),
  ),
)

/** resvg takes any font when a family is missing, so name the stand-in. It does not understand quotes here. */
export const withFallbackFonts = (svg: string) =>
  svg.replace(
    / font-family="(Arial|Helvetica|Times New Roman)(?=[",])/gi,
    (found, family: string) => `${found}, ${/^times/i.test(family) ? 'Liberation Serif' : 'Viewer Sans'}`,
  )
