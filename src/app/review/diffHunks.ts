import { createHash, type Hash } from 'node:crypto'
import type { DiffPoint, DiffSide } from '../../forge/types'

export interface FileHunks {
  oldPath: string
  hunks: DiffPoint[][]
  // Changes when the file's diff does. Line numbers are left out, so moving the change in the
  // file keeps it. A file without hunks, such as a binary one, goes by its blob ids.
  fingerprint: string
}

const HUNK_HEADER = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/

const ESCAPES: Record<string, number> = { n: 10, t: 9, r: 13, '"': 34, '\\': 92 }

// Git quotes a path with special characters, and writes its UTF-8 bytes as octal escapes.
function unquote(path: string): string {
  if (!path.startsWith('"') || !path.endsWith('"')) {
    return path
  }
  const body = path.slice(1, -1)
  const bytes: number[] = []
  for (let i = 0; i < body.length; i++) {
    const char = String.fromCodePoint(body.codePointAt(i) ?? 0)
    if (char !== '\\') {
      bytes.push(...Buffer.from(char))
      i += char.length - 1
      continue
    }
    const octal = /^[0-7]{3}/.exec(body.slice(i + 1))?.[0]
    if (octal) {
      bytes.push(parseInt(octal, 8))
      i += 3
    } else {
      const next = body[++i] ?? ''
      bytes.push(ESCAPES[next] ?? next.charCodeAt(0))
    }
  }
  return Buffer.from(bytes).toString('utf8')
}

function headerPath(rest: string): string | null {
  const path = unquote(rest.trim())
  return path === '/dev/null' ? null : path.replace(/^[ab]\//, '')
}

const QUOTED_PAIR = /^("(?:[^"\\]|\\.)*") ("(?:[^"\\]|\\.)*")$/

// The paths of `diff --git a/<old> b/<new>`. Unquoted, they are told apart only when equal, which
// is enough: a rename also has `rename from` and `rename to` lines.
function gitLinePaths(rest: string): [string, string] | null {
  const quoted = QUOTED_PAIR.exec(rest)
  if (quoted) {
    const [oldPath, newPath] = [headerPath(quoted[1] ?? ''), headerPath(quoted[2] ?? '')]
    return oldPath && newPath ? [oldPath, newPath] : null
  }
  const length = (rest.length - 5) / 2
  const path = rest.slice(2, 2 + length)
  return Number.isInteger(length) && rest === `a/${path} b/${path}` ? [path, path] : null
}

function startFile(line: string): ParsingFile {
  const [oldPath, newPath] = gitLinePaths(line.slice('diff --git '.length)) ?? [null, null]
  return { oldPath, newPath, hunks: [], headers: [], hash: createHash('sha1') }
}

interface ParsingFile {
  oldPath: string | null
  newPath: string | null
  hunks: DiffPoint[][]
  headers: string[]
  hash: Hash
}

interface Counters {
  oldIndex: number
  newIndex: number
  oldLeft: number
  newLeft: number
}

function hunkLine(kind: string | undefined, at: Counters): DiffPoint | null {
  const { oldIndex, newIndex } = at
  if (kind === ' ') {
    at.oldIndex++
    at.newIndex++
    at.oldLeft--
    at.newLeft--
    return { oldLine: oldIndex, newLine: newIndex, oldIndex, newIndex }
  }
  if (kind === '-') {
    at.oldIndex++
    at.oldLeft--
    return { oldLine: oldIndex, newLine: null, oldIndex, newIndex }
  }
  if (kind === '+') {
    at.newIndex++
    at.newLeft--
    return { oldLine: null, newLine: newIndex, oldIndex, newIndex }
  }
  return null
}

function fingerprint(file: ParsingFile): string {
  if (file.hunks.length === 0) {
    file.hash.update(file.headers.join('\n'))
  }
  return file.hash.update(`\0${file.oldPath ?? ''}\0${file.newPath ?? ''}`).digest('hex')
}

// The hunks of each file of a git diff, by the file's path after the change.
export function parseGitDiff(text: string): Map<string, FileHunks> {
  const files = new Map<string, FileHunks>()
  let file: ParsingFile | null = null
  let hunk: DiffPoint[] = []
  const at: Counters = { oldIndex: 0, newIndex: 0, oldLeft: 0, newLeft: 0 }

  const finish = () => {
    const path = file?.newPath ?? file?.oldPath
    if (file && path) {
      files.set(path, {
        oldPath: file.oldPath ?? path,
        hunks: file.hunks,
        fingerprint: fingerprint(file),
      })
    }
  }

  for (const line of text.split('\n')) {
    // A hunk shorter than its header said ends at the first line that is not one of its lines,
    // which is read again as a header, so a truncated hunk cannot swallow the next file.
    if (file && (at.oldLeft > 0 || at.newLeft > 0)) {
      const point = hunkLine(line[0], at)
      if (point || line[0] === '\\') {
        file.hash.update(`${line}\n`)
        if (point) {
          hunk.push(point)
        }
        continue
      }
      at.oldLeft = 0
      at.newLeft = 0
    }
    if (line.startsWith('diff --git ')) {
      finish()
      file = startFile(line)
      continue
    }
    if (!file) {
      continue
    }
    if (line.startsWith('--- ')) {
      file.oldPath = headerPath(line.slice(4))
    } else if (line.startsWith('+++ ')) {
      file.newPath = headerPath(line.slice(4))
    } else if (line.startsWith('rename from ')) {
      file.oldPath = unquote(line.slice('rename from '.length))
    } else if (line.startsWith('rename to ')) {
      file.newPath = unquote(line.slice('rename to '.length))
    } else {
      const header = HUNK_HEADER.exec(line)
      if (header) {
        at.oldIndex = Number(header[1])
        at.oldLeft = header[2] === undefined ? 1 : Number(header[2])
        at.newIndex = Number(header[3])
        at.newLeft = header[4] === undefined ? 1 : Number(header[4])
        hunk = []
        file.hunks.push(hunk)
        file.hash.update('@@\n')
      } else {
        file.headers.push(line)
      }
    }
  }
  finish()
  return files
}

function sideLine(point: DiffPoint, side: DiffSide): number | null {
  return side === 'left' ? point.oldLine : point.newLine
}

// The 1-based, inclusive line span of each hunk on one side of the diff.
export function commentingLines(
  file: FileHunks | undefined,
  side: DiffSide,
): Array<[number, number]> {
  return (file?.hunks ?? []).flatMap((hunk) => {
    const lines = hunk.flatMap((point) => sideLine(point, side) ?? [])
    return lines.length > 0 ? [[Math.min(...lines), Math.max(...lines)] as [number, number]] : []
  })
}

// The diff lines of a 1-based span on one side, when the span lies in one hunk.
export function diffRange(
  file: FileHunks | undefined,
  side: DiffSide,
  startLine: number,
  endLine: number,
): { start: DiffPoint; end: DiffPoint } | null {
  for (const hunk of file?.hunks ?? []) {
    const start = hunk.find((point) => sideLine(point, side) === startLine)
    const end = hunk.find((point) => sideLine(point, side) === endLine)
    if (start && end) {
      return { start, end }
    }
  }
  return null
}
