import { describe, expect, test } from 'vitest'
import {
  listRefs,
  refLayout,
  refNote,
  visibleRefs,
  type Ref,
} from '../../webview/src/graph/refPlacement'

const plain = {
  localBookmarks: [],
  remoteBookmarks: [],
  tags: [],
  workingCopies: [],
  isWorkingCopy: false,
}
const local = (name: string, flags = {}) => ({ name, synced: true, conflict: false, ...flags })
const remote = (name: string, tracked = true) => ({ name, remote: 'origin', tracked })
const labels = (refs: readonly Ref[]) => refs.map((ref) => ref.label)

describe('refLayout', () => {
  test.each([
    ['below', false, true, 6],
    ['below', true, true, 6],
    ['auto', false, false, 2],
    ['auto', true, true, 6],
    ['inline', false, false, 2],
    ['inline', true, false, 1],
  ] as const)('%s, narrow %s: below %s, at most %i', (placement, isNarrow, isBelow, limit) => {
    expect(refLayout(placement, isNarrow)).toEqual({ isBelow, limit })
  })

  test('returns the same object each time, so memoized rows do not render again', () => {
    expect(refLayout('auto', true)).toBe(refLayout('auto', true))
  })
})

describe('listRefs', () => {
  test('lists local bookmarks, remote bookmarks, tags and workspaces in that order', () => {
    const commit = {
      ...plain,
      workingCopies: ['docs'],
      tags: ['v1'],
      remoteBookmarks: [remote('theirs')],
      localBookmarks: [local('mine')],
    }
    expect(labels(listRefs(commit, true))).toEqual(['mine', 'theirs@origin', 'v1', 'docs@'])
  })

  test('leaves out the remote side of a local bookmark', () => {
    const commit = { ...plain, localBookmarks: [local('a')], remoteBookmarks: [remote('a')] }
    expect(labels(listRefs(commit, true))).toEqual(['a'])
  })

  test('leaves out tags when they are turned off', () => {
    expect(listRefs({ ...plain, tags: ['v1'] }, false)).toEqual([])
  })

  test('names the workspace of the working copy only when others share the change', () => {
    const here = { ...plain, isWorkingCopy: true }
    expect(listRefs({ ...here, workingCopies: ['default'] }, true)).toEqual([])
    expect(labels(listRefs({ ...here, workingCopies: ['default', 'docs'] }, true))).toEqual([
      'default@',
      'docs@',
    ])
  })
})

describe('visibleRefs', () => {
  const refs = listRefs({ ...plain, tags: ['a', 'b', 'c', 'd'] }, true)

  test('shows everything up to the limit', () => {
    expect(visibleRefs(refs, 4)).toEqual({ shown: refs, hiddenCount: 0 })
  })

  test('counts the rest', () => {
    const { shown, hiddenCount } = visibleRefs(refs, 2)
    expect(labels(shown)).toEqual(['a', 'b'])
    expect(hiddenCount).toBe(2)
  })
})

describe('refNote', () => {
  const note = (commit: Partial<typeof plain> | object) =>
    listRefs({ ...plain, ...commit }, true).map(refNote)

  test('says what is special about a bookmark', () => {
    expect(
      note({
        localBookmarks: [
          local('synced'),
          local('new', { synced: false }),
          local('split', { synced: false, conflict: true }),
        ],
        remoteBookmarks: [remote('tracked'), remote('other', false)],
      }),
    ).toEqual([null, 'not pushed', 'conflicted', null, 'not tracked'])
  })

  test('says nothing about tags and workspaces', () => {
    expect(note({ tags: ['v1'], workingCopies: ['docs'] })).toEqual([null, null])
  })
})
