import { describe, expect, test } from 'vitest'
import type { ChangedFile, Commit } from '../../shared/model'
import { anchorThreads, loadReview, previousChange } from '../../src/app/review/reviewSession'
import type { JjRepo } from '../../src/jj/repo'
import type { ReviewThread } from '../../src/forge/types'
import { carryPrevious } from '../../src/app/review/reviewFlow'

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

describe('loadReview', () => {
  test('loads the review without its hunks when the diff cannot be read', async () => {
    const repo = {
      commitIds: async (revset: string) => [revset.startsWith('fork_point') ? 'fork' : 'head'],
      diffFiles: async () => [],
      diffGitRange: async () => {
        throw new Error('output too large')
      },
    } as unknown as JjRepo
    const target = {
      number: 7,
      title: 't',
      url: '',
      headSha: 'head',
      headBranch: 'feat',
      baseBranch: 'main',
      headRemote: 'origin',
      baseRemote: 'origin',
      previous: null,
      reviewChangeId: null,
    }

    const loaded = await loadReview(repo, null, target)

    expect(loaded).toMatchObject({ forkPointId: 'fork', diffError: 'output too large' })
    expect(loaded.hunks.size).toBe(0)
  })
})

describe('previousChange', () => {
  test('keeps the change and its parents', () => {
    const commit = { changeId: 'c', parents: ['p'], isEmpty: true, description: '' } as Commit

    expect(previousChange(commit)).toEqual({ changeId: 'c', parentIds: ['p'] })
  })
})

describe('carryPrevious', () => {
  const before = { changeId: 'a', parentIds: ['p'] }
  const first = {
    number: 1,
    title: 'One',
    url: '',
    headSha: 'h1',
    headBranch: 'one',
    baseBranch: 'main',
    headRemote: 'origin',
    baseRemote: 'origin',
    previous: before,
    reviewChangeId: 'r1',
  }
  const second = { ...first, number: 2, headSha: 'h2', previous: null, reviewChangeId: null }

  test('keeps the way back to the change before the first review', () => {
    expect(carryPrevious(first, second).previous).toEqual(before)
    const checkedOut = { ...second, previous: { changeId: 'r1', parentIds: ['h1'] } }
    expect(carryPrevious(first, checkedOut).previous).toEqual(before)
  })

  test('keeps the new way back when the new review started elsewhere, or there was none', () => {
    const elsewhere = { ...second, previous: { changeId: 'b', parentIds: ['q'] } }
    expect(carryPrevious(first, elsewhere)).toBe(elsewhere)
    expect(carryPrevious(null, second)).toBe(second)
    expect(carryPrevious({ ...first, previous: null }, second)).toBe(second)
  })
})
