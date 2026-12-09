const FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})(.*)$/

export interface Fence {
  marker: string
  info: string
}

function opening(line: string): Fence | null {
  const match = FENCE_OPEN.exec(line)
  if (!match) {
    return null
  }
  const [, marker = '', info = ''] = match
  return marker.startsWith('`') && info.includes('`') ? null : { marker, info: info.trim() }
}

function closes(line: string, fence: Fence): boolean {
  const trimmed = line.trim()
  return (
    /^ {0,3}\S/.test(line) &&
    trimmed.length >= fence.marker.length &&
    [...trimmed].every((char) => char === fence.marker[0])
  )
}

export interface MarkdownMappers {
  // The lines a fenced block shows as. An unclosed block runs to the end.
  fenced?: (fence: Fence, inner: readonly string[], original: readonly string[]) => string[]
  prose?: (line: string) => string
}

// Rewrites markdown block by block, telling fenced code from the text around it.
export function mapMarkdown(body: string, mappers: MarkdownMappers): string {
  const lines = body.split('\n')
  const shown: string[] = []
  let index = 0
  while (index < lines.length) {
    const line = lines[index] ?? ''
    const fence = opening(line)
    if (!fence) {
      shown.push(mappers.prose ? mappers.prose(line) : line)
      index += 1
      continue
    }
    const end = lines.findIndex((next, at) => at > index && closes(next, fence))
    const last = end === -1 ? lines.length : end
    const original = lines.slice(index, last + 1)
    const inner = lines.slice(index + 1, last)
    shown.push(...(mappers.fenced ? mappers.fenced(fence, inner, original) : original))
    index = last + 1
  }
  return shown.join('\n')
}

// GitHub breaks a comment's line where its text does; CommonMark, as VS Code renders it, joins them.
export function hardLineBreaks(body: string): string {
  return mapMarkdown(body.replace(/\r\n?/g, '\n'), {
    prose: (line) => (line.trim() === '' || /( {2}|\\)$/.test(line) ? line : `${line}  `),
  })
}
