/** How alike two texts are, from 0 to 1 (Ratcliff and Obershelp), as difflib.SequenceMatcher of Python counts it. */
export function similarity(a: string, b: string): number {
  return a.length + b.length ? (2 * matching(a, b)) / (a.length + b.length) : 1
}

/** Characters in the longest common part, plus those in common before and after it. */
function matching(a: string, b: string): number {
  let length = 0
  let atA = 0
  let atB = 0
  for (let i = 0; i < a.length; i++) {
    for (let j = 0; j < b.length; j++) {
      let same = 0
      while (i + same < a.length && j + same < b.length && a[i + same] === b[j + same]) same++
      if (same > length) [length, atA, atB] = [same, i, j]
    }
  }
  if (!length) return 0
  return length + matching(a.slice(0, atA), b.slice(0, atB)) + matching(a.slice(atA + length), b.slice(atB + length))
}
