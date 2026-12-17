import { describe, expect, test } from 'vitest'
import type { RequestBadge, RequestState } from '../../shared/protocol'
import { shownRequests } from '../../shared/shownRequests'

function request(number: number, headBranch: string, state: RequestState): RequestBadge {
  return {
    number,
    title: `PR ${number}`,
    url: `https://example.com/${number}`,
    state,
    ci: 'none',
    isMine: true,
    checks: [],
    headBranch,
    baseBranch: 'main',
  }
}

function shown(requests: readonly RequestBadge[], trunkName: string | null = 'main'): number[] {
  return shownRequests(requests, trunkName).map((r) => r.number)
}

describe('shownRequests', () => {
  test.each(['draft', 'open', 'reviewed', 'approved'] as const)(
    'shows a %s request, on the trunk too',
    (state) => {
      expect(shown([request(1, 'feat', state), request(2, 'main', state)])).toEqual([1, 2])
    },
  )

  test('shows every open request of a branch', () => {
    expect(shown([request(2, 'feat', 'open'), request(1, 'feat', 'draft')])).toEqual([2, 1])
  })

  test('never shows a closed request', () => {
    expect(shown([request(1, 'feat', 'closed'), request(2, 'main', 'closed')])).toEqual([])
  })

  test('shows only the newest merged request of a branch, in any order', () => {
    const merged = [1, 3, 2].map((number) => request(number, 'feat', 'merged'))

    expect(shown(merged)).toEqual([3])
  })

  test('shows a merged request next to a newer closed one', () => {
    expect(shown([request(2, 'feat', 'closed'), request(1, 'feat', 'merged')])).toEqual([1])
  })

  test('hides a merged request once its branch has an open one', () => {
    expect(
      shown([
        request(1, 'feat', 'merged'),
        request(2, 'feat', 'open'),
        request(3, 'other', 'merged'),
      ]),
    ).toEqual([2, 3])
  })

  test('hides the merged requests of the trunk', () => {
    const requests = [request(1, 'main', 'merged'), request(2, 'feat', 'merged')]

    expect(shown(requests)).toEqual([2])
    expect(shown(requests, null)).toEqual([1, 2])
  })
})
