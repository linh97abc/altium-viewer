export const baseName = (path: string) => path.split(/[\\/]/).pop()!

/** Resolve an Altium document path (always `\`-separated on disk) against the folder of another file. */
export function resolvePath(from: string, document: string): string {
  if (/^([a-z]:[\\/]|\\\\|\/)/i.test(document)) return document
  const windows = /^[a-z]:|^\\\\/i.test(from)
  const separator = windows ? '\\' : '/'
  const parts = from.split(windows ? /[\\/]/ : /\//).slice(0, -1)
  for (const part of document.split(/[\\/]/)) {
    if (part === '..') parts.pop()
    else if (part && part !== '.') parts.push(part)
  }
  return parts.join(separator)
}
