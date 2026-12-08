import type { ForgeKind } from '../../../shared/protocol'

const FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})(.*)$/
const SUGGESTION_INFO = /^[ \t]*suggestion(?::-\d+\+\d+)?[ \t]*$/

interface Fence {
  marker: string
  isSuggestion: boolean
}

function fenceAround(lines: readonly string[]): string {
  const runs = lines.flatMap((line) => line.match(/`+/g) ?? []).map((run) => run.length)
  return '`'.repeat(Math.max(3, ...runs.map((length) => length + 1)))
}

// GitLab places a multi-line comment on its last line, so the lines above it are counted.
export function suggestionBlock(lines: readonly string[], kind: ForgeKind): string {
  const fence = fenceAround(lines)
  const offset = kind === 'gitlab' && lines.length > 1 ? `:-${lines.length - 1}+0` : ''
  return `${fence}suggestion${offset}\n${lines.map((line) => `${line}\n`).join('')}${fence}\n`
}

export function withSuggestion(typed: string, block: string): string {
  const text = typed.trimEnd()
  return text ? `${text}\n\n${block}` : block
}

function opening(line: string): Fence | null {
  const match = FENCE_OPEN.exec(line)
  if (!match) {
    return null
  }
  const [, marker = '', info = ''] = match
  if (marker.startsWith('`') && info.includes('`')) {
    return null
  }
  return { marker, isSuggestion: SUGGESTION_INFO.test(info) }
}

function closes(line: string, fence: Fence): boolean {
  const trimmed = line.trim()
  return (
    /^ {0,3}\S/.test(line) &&
    trimmed.length >= fence.marker.length &&
    [...trimmed].every((char) => char === fence.marker[0])
  )
}

function shownSuggestion(fence: Fence, lines: readonly string[]): string[] {
  if (lines.length === 0) {
    return ['**Suggested change:** remove the lines.']
  }
  return [
    '**Suggested change**',
    `${fence.marker}diff`,
    ...lines.map((line) => `+${line}`),
    fence.marker,
  ]
}

// VS Code renders markdown without the forges' suggestion blocks, so they become diffs.
export function showSuggestions(body: string): string {
  const lines = body.split('\n')
  const shown: string[] = []
  let index = 0
  while (index < lines.length) {
    const line = lines[index] ?? ''
    const fence = opening(line)
    if (!fence) {
      shown.push(line)
      index += 1
      continue
    }
    const end = lines.findIndex((next, at) => at > index && closes(next, fence))
    const last = end === -1 ? lines.length : end
    shown.push(
      ...(fence.isSuggestion
        ? shownSuggestion(fence, lines.slice(index + 1, last))
        : lines.slice(index, last + 1)),
    )
    index = last + 1
  }
  return shown.join('\n')
}
