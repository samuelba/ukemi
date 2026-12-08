import { describe, expect, test } from 'vitest'
import type { ChangedFile, Commit } from '../../shared/model'
import { anchorThreads, previousChange } from '../../src/app/review/reviewSession'
import type { ReviewThread } from '../../src/forge/types'

function thread(overrides: Partial<ReviewThread> = {}): ReviewThread {
  return {
    id: 't',
    path: 'src/new.ts',
    oldPath: null,
    side: 'right',
    startLine: null,
    line: 5,
    isResolved: false,
    isOutdated: false,
    comments: [],
    ...overrides,
  }
}

const review = {
  headCommitId: 'head',
  forkPointId: 'fork',
  files: [{ path: 'src/new.ts', sourcePath: 'src/old.ts', status: 'renamed' } as ChangedFile],
}

describe('anchorThreads', () => {
  test('puts a right-side thread on the head, 0-based', () => {
    const [anchor] = anchorThreads([thread()], review)

    expect(anchor).toMatchObject({ commitId: 'head', path: 'src/new.ts', startLine: 4, endLine: 4 })
  })

  test('puts a left-side thread on the fork point, at the file name before a rename', () => {
    const anchors = anchorThreads(
      [thread({ side: 'left' }), thread({ side: 'left', oldPath: 'given.ts' })],
      review,
    )

    expect(anchors.map(({ commitId, path }) => ({ commitId, path }))).toEqual([
      { commitId: 'fork', path: 'src/old.ts' },
      { commitId: 'fork', path: 'given.ts' },
    ])
  })

  test('spans a multi-line thread and puts a file thread on the first line', () => {
    const anchors = anchorThreads(
      [
        thread({ startLine: 2, line: 6 }),
        thread({ line: null }),
        thread({ startLine: 9, line: 3 }),
      ],
      review,
    )

    expect(anchors.map(({ startLine, endLine }) => [startLine, endLine])).toEqual([
      [1, 5],
      [0, 0],
      [2, 2],
    ])
  })
})

describe('previousChange', () => {
  test('keeps the change and its parents', () => {
    const commit = { changeId: 'c', parents: ['p'], isEmpty: true, description: '' } as Commit

    expect(previousChange(commit)).toEqual({ changeId: 'c', parentIds: ['p'] })
  })
})
