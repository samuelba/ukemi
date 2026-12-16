import type { Commit, LocalBookmark, RemoteBookmark } from '../../../shared/model'
import type { RefPlacement } from '../../../shared/protocol'

// Below this width for the text of a row, `auto` moves the badges to the second line.
export const NARROW_TEXT_PX = 420

// Where the refs of a row go, and how many show before the rest is only counted.
export interface RefLayout {
  isBelow: boolean
  limit: number
}

const BELOW: RefLayout = { isBelow: true, limit: 6 }
const INLINE: RefLayout = { isBelow: false, limit: 2 }
const INLINE_NARROW: RefLayout = { isBelow: false, limit: 1 }

export type Ref =
  | { kind: 'local'; label: string; bookmark: LocalBookmark }
  | { kind: 'remote'; label: string; bookmark: RemoteBookmark }
  | { kind: 'tag'; label: string }
  | { kind: 'workspace'; label: string; name: string }

type RefSource = Pick<
  Commit,
  'localBookmarks' | 'remoteBookmarks' | 'tags' | 'workingCopies' | 'isWorkingCopy'
>

// Returns shared objects, so the memoized rows keep their props across renders.
export function refLayout(placement: RefPlacement, isNarrow: boolean): RefLayout {
  if (placement === 'below' || (placement === 'auto' && isNarrow)) {
    return BELOW
  }
  return isNarrow ? INLINE_NARROW : INLINE
}

export function listRefs(commit: RefSource, showGitTags: boolean): Ref[] {
  const localNames = new Set(commit.localBookmarks.map((b) => b.name))
  const isOnlyHere = commit.isWorkingCopy && commit.workingCopies.length === 1
  return [
    ...commit.localBookmarks.map((bookmark): Ref => ({
      kind: 'local',
      label: bookmark.name,
      bookmark,
    })),
    ...commit.remoteBookmarks
      .filter((b) => !localNames.has(b.name))
      .map((bookmark): Ref => ({
        kind: 'remote',
        label: `${bookmark.name}@${bookmark.remote}`,
        bookmark,
      })),
    ...(showGitTags ? commit.tags.map((tag): Ref => ({ kind: 'tag', label: tag })) : []),
    ...(isOnlyHere
      ? []
      : commit.workingCopies.map((name): Ref => ({ kind: 'workspace', label: `${name}@`, name }))),
  ]
}

export function visibleRefs(
  refs: readonly Ref[],
  limit: number,
): { shown: readonly Ref[]; hiddenCount: number } {
  return { shown: refs.slice(0, limit), hiddenCount: Math.max(0, refs.length - limit) }
}

export function refNote(ref: Ref): string | null {
  if (ref.kind === 'local') {
    return ref.bookmark.conflict ? 'conflicted' : ref.bookmark.synced ? null : 'not pushed'
  }
  return ref.kind === 'remote' && !ref.bookmark.tracked ? 'not tracked' : null
}
