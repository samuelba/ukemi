import type { ChangedFile, FileStatus } from '../../shared/model'

// How the Explorer marks one file of the working copy.
export type FileMark = { kind: 'conflict' } | { kind: 'change'; status: FileStatus }

// The marks of the working copy's files, by repository-relative path. Conflicts are always
// marked: Git sees a jj conflict as a modified file. Changes are marked only when asked, since the
// Git extension already marks them in a colocated repository. Removed files are not in the
// Explorer, so they get no mark.
export function fileMarks(
  files: readonly ChangedFile[],
  showChanges: boolean,
): Map<string, FileMark> {
  const marks = new Map<string, FileMark>()
  for (const file of files) {
    if (file.isConflicted) {
      marks.set(file.path, { kind: 'conflict' })
    } else if (showChanges && file.status !== 'removed') {
      marks.set(file.path, { kind: 'change', status: file.status })
    }
  }
  return marks
}

function sameMark(a: FileMark | undefined, b: FileMark | undefined): boolean {
  if (!a || !b) {
    return a === b
  }
  if (a.kind === 'conflict' || b.kind === 'conflict') {
    return a.kind === b.kind
  }
  return a.status === b.status
}

// The keys whose mark was added, removed or changed between two sets of marks.
export function changedKeys<K>(
  before: ReadonlyMap<K, FileMark>,
  after: ReadonlyMap<K, FileMark>,
): K[] {
  const keys = new Set([...before.keys(), ...after.keys()])
  return [...keys].filter((key) => !sameMark(before.get(key), after.get(key)))
}
