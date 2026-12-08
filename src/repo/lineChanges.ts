// One change of VS Code's quick diff, in lines counted from 1. An insertion has an
// originalEndLineNumber of 0 and starts after originalStartLineNumber. A deletion has a
// modifiedEndLineNumber of 0 and sits after modifiedStartLineNumber.
export interface LineChange {
  originalStartLineNumber: number
  originalEndLineNumber: number
  modifiedStartLineNumber: number
  modifiedEndLineNumber: number
}

const LINE_FIELDS = [
  'originalStartLineNumber',
  'originalEndLineNumber',
  'modifiedStartLineNumber',
  'modifiedEndLineNumber',
] as const

export function isLineChange(value: unknown): value is LineChange {
  return (
    typeof value === 'object' &&
    value !== null &&
    LINE_FIELDS.every((field) => Number.isInteger((value as Record<string, unknown>)[field]))
  )
}

// Splits as the editor does, so that the line numbers of a change match. A final line break
// leaves an empty last line.
function lines(text: string): string[] {
  return text.split(/\r\n|\r|\n/)
}

// The original text with only the given changes of the modified text applied. The changes are in
// order, as the quick diff lists them. Leaving one change out reverts it.
export function applyLineChanges(
  original: string,
  modified: string,
  changes: readonly LineChange[],
  eol: string,
): string {
  const from = lines(original)
  const to = lines(modified)
  const result: string[] = []
  let next = 0
  for (const change of changes) {
    const isInsertion = change.originalEndLineNumber === 0
    const isDeletion = change.modifiedEndLineNumber === 0
    const start = isInsertion ? change.originalStartLineNumber : change.originalStartLineNumber - 1
    result.push(...from.slice(next, start))
    if (!isDeletion) {
      result.push(...to.slice(change.modifiedStartLineNumber - 1, change.modifiedEndLineNumber))
    }
    next = isInsertion ? change.originalStartLineNumber : change.originalEndLineNumber
  }
  result.push(...from.slice(next))
  return result.join(eol)
}
