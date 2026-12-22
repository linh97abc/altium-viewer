/**
 * Altium text expressions: `=Value`, `=Value + ' ' + Tolerance`.
 * Names are case-insensitive. A lookup returns undefined for unknown names.
 */
export type Lookup = (name: string) => string | undefined

const TOKEN = /\s*(?:'([^']*)'|\+|([^+']+))/gy

export function evaluateExpression(text: string, lookup: Lookup, depth = 0): string {
  if (!text.startsWith('=') || depth > 8) return text
  const source = text.slice(1)
  let output = ''
  let resolvedAny = false
  TOKEN.lastIndex = 0
  while (TOKEN.lastIndex < source.length) {
    const match = TOKEN.exec(source)
    if (!match) return text
    if (match[1] !== undefined) output += match[1]
    else if (match[2] !== undefined) {
      const name = match[2].trim()
      if (!name) continue
      const value = lookup(name)
      if (value === undefined) continue
      resolvedAny = true
      // A parameter that refers to itself (Revision = "=Revision") cannot resolve here.
      if (value.slice(1).trim().toLowerCase() === name.toLowerCase() && value.startsWith('=')) return text
      output += evaluateExpression(value, lookup, depth + 1)
    }
  }
  // Altium leaves a reference it knows nothing about on screen as typed.
  return resolvedAny ? output.trim() : text
}
