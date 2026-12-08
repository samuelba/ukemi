import type { ForgeKind } from '../../../shared/protocol'
import { mapMarkdown, type Fence } from './markdownBlocks'

const SUGGESTION_INFO = /^suggestion(?::-(\d+)\+(\d+))?$/

export interface Suggestion {
  lines: string[]
  // GitLab's lines above and below the comment's line. Null without offsets.
  above: number | null
  below: number | null
}

// 1-based, both ends included.
export interface LineRange {
  start: number
  end: number
}

// The first suggestion of a comment.
export function suggestionOf(body: string): Suggestion | null {
  let found: Suggestion | null = null
  mapMarkdown(body, {
    fenced: (fence, inner, original) => {
      const match = SUGGESTION_INFO.exec(fence.info)
      if (match && !found) {
        const [, above, below] = match
        found = {
          lines: [...inner],
          above: above === undefined ? null : Number(above),
          below: below === undefined ? null : Number(below),
        }
      }
      return [...original]
    },
  })
  return found
}

// GitHub replaces the commented lines. GitLab replaces the comment's line, widened by the offsets.
export function suggestedRange(
  suggestion: Suggestion,
  thread: { startLine: number | null; line: number | null },
  kind: ForgeKind,
): LineRange | null {
  const { startLine, line } = thread
  if (line === null) {
    return null
  }
  const range =
    kind === 'gitlab'
      ? { start: line - (suggestion.above ?? 0), end: line + (suggestion.below ?? 0) }
      : { start: startLine ?? line, end: line }
  return range.start >= 1 ? range : null
}

export function linesIn(lines: readonly string[], range: LineRange): string[] | null {
  return range.end <= lines.length ? lines.slice(range.start - 1, range.end) : null
}

// Where the head's lines of a range are in the file now: at the same place, or the one place they
// moved to. Null when they changed, or show up more than once away from their place.
export function rangeInFile(
  file: readonly string[],
  head: readonly string[],
  range: LineRange,
): LineRange | null {
  const wanted = linesIn(head, range)
  if (!wanted || wanted.length === 0) {
    return null
  }
  const matchesAt = (start: number) =>
    wanted.every((line, offset) => file[start - 1 + offset] === line)
  if (matchesAt(range.start)) {
    return range
  }
  const starts = Array.from({ length: file.length - wanted.length + 1 }, (_, index) => index + 1)
  const found = starts.filter(matchesAt)
  const start = found.length === 1 ? found[0] : undefined
  return start === undefined ? null : { start, end: start + wanted.length - 1 }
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
  return mapMarkdown(body, {
    fenced: (fence, inner, original) =>
      SUGGESTION_INFO.test(fence.info) ? shownSuggestion(fence, inner) : [...original],
  })
}
