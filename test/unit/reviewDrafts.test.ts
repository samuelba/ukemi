import { describe, expect, test, vi } from 'vitest'
import type { CommandEnv } from '../../src/app/commands/context'
import { parseGitDiff } from '../../src/app/review/diffHunks'
import {
  commentRanges,
  discardReview,
  forgeAction,
  newThreadAt,
  pendingLabel,
  settleDrafts,
  submitReview,
} from '../../src/app/review/reviewDrafts'
import { draftCount, isDraftThread, withoutDrafts } from '../../src/app/review/reviewSession'
import type { PendingReviewApi, ReviewComment, ReviewThread } from '../../src/forge/types'

const review = {
  hunks: parseGitDiff(
    [
      'diff --git a/old.ts b/new.ts',
      '--- a/old.ts',
      '+++ b/new.ts',
      '@@ -1,2 +1,3 @@',
      ' keep',
      '-gone',
      '+added',
      '+more',
    ].join('\n'),
  ),
}

describe('comment placement', () => {
  test('takes comments on the lines of the diff, on each side', () => {
    expect(commentRanges(review, 'right', 'new.ts')).toEqual([[1, 3]])
    expect(commentRanges(review, 'left', 'old.ts')).toEqual([[1, 2]])
    expect(commentRanges(review, 'left', 'new.ts')).toEqual([])
    expect(commentRanges(review, 'right', 'other.ts')).toEqual([])
  })

  test('places a new thread by the path at the head, from either side', () => {
    expect(newThreadAt(review, 'right', 'new.ts', { start: 3, end: 1 }, 'x')).toEqual({
      path: 'new.ts',
      oldPath: 'old.ts',
      side: 'right',
      start: { oldLine: 1, newLine: 1, oldIndex: 1, newIndex: 1 },
      end: { oldLine: null, newLine: 3, oldIndex: 3, newIndex: 3 },
      body: 'x',
    })
    expect(newThreadAt(review, 'left', 'old.ts', { start: 2, end: 2 }, 'x')).toMatchObject({
      path: 'new.ts',
      side: 'left',
      end: { oldLine: 2, newLine: null },
    })
    expect(newThreadAt(review, 'right', 'new.ts', { start: 4, end: 4 }, 'x')).toBeNull()
    expect(newThreadAt(review, 'left', 'missing.ts', { start: 1, end: 1 }, 'x')).toBeNull()
  })
})

function comment(isDraft: boolean): ReviewComment {
  return { id: 'c', author: null, body: '', createdAt: '', url: null, isDraft }
}

function thread(comments: ReviewComment[]): ReviewThread {
  return {
    id: 't',
    path: 'a',
    oldPath: null,
    side: 'right',
    startLine: 1,
    line: 1,
    isResolved: false,
    isOutdated: false,
    comments,
  }
}

describe('drafts', () => {
  test('counts the drafts and tells a thread of drafts only', () => {
    const threads = [thread([comment(false), comment(true)]), thread([comment(true)])]

    expect(draftCount(threads)).toBe(2)
    expect(threads.map(isDraftThread)).toEqual([false, true])
    expect(isDraftThread(thread([]))).toBe(false)
    expect([pendingLabel(1), pendingLabel(3)]).toEqual(['1 pending comment', '3 pending comments'])
  })

  test('leaves out the drafts, and the threads of drafts only', () => {
    const published = comment(false)
    const threads = [thread([published, comment(true)]), thread([comment(true)])]

    expect(withoutDrafts(threads)).toEqual([thread([published])])
  })
})

interface Answers {
  ask?: string
  pick?: string
  input?: string
}

function setup(answers: Answers, fails = false) {
  const api = {
    verdicts: ['comment', 'approve'],
    submit: vi.fn(async () => {
      if (fails) {
        throw new Error('forbidden')
      }
    }),
    discard: vi.fn(async () => undefined),
  } as unknown as PendingReviewApi
  const errors: string[] = []
  const infos: string[] = []
  const asked: string[] = []
  const env = {
    ui: {
      ask: async (_level: string, text: string, _options: unknown, ...actions: string[]) => {
        asked.push(text)
        return actions.find((action) => action === answers.ask)
      },
      info: async (text: string) => {
        infos.push(text)
        return undefined
      },
      pick: async <T extends { label: string }>(items: T[]) =>
        items.find((item) => item.label.includes(answers.pick ?? '?')),
      input: async () => answers.input,
      progress: async <T>(_title: string, task: () => Promise<T>) => task(),
      error: async (text: string) => {
        errors.push(text)
        return undefined
      },
    },
  } as unknown as CommandEnv
  return { api, env, errors, infos, asked }
}

describe('submitReview', () => {
  test('submits the picked verdict with the summary', async () => {
    const { api, env, infos } = setup({ pick: 'Approve', input: 'LGTM' })

    expect(await submitReview(env, api, 7, 2)).toBe(true)
    expect(api.submit).toHaveBeenCalledWith('approve', 'LGTM')
    expect(infos).toEqual(['Ukemi: submitted the review of #7.'])
  })

  test('stops when the user cancels the verdict or the summary', async () => {
    const noVerdict = setup({ input: '' })
    const noSummary = setup({ pick: 'Comment' })

    expect(await submitReview(noVerdict.env, noVerdict.api, 7, 0)).toBe(false)
    expect(await submitReview(noSummary.env, noSummary.api, 7, 0)).toBe(false)
    expect(noSummary.api.submit).not.toHaveBeenCalled()
  })

  test('shows a forge refusal', async () => {
    const { api, env, errors } = setup({ pick: 'Comment', input: '' }, true)

    expect(await submitReview(env, api, 7, 1)).toBe(false)
    expect(errors).toEqual(['Ukemi: Submit the review of #7 failed: forbidden'])
  })
})

describe('settleDrafts', () => {
  test('ends at once without drafts', async () => {
    const { api, env } = setup({})

    expect(await settleDrafts(env, api, 7, 0)).toBe(true)
  })

  test('keeps, discards or submits the drafts', async () => {
    const keep = setup({ ask: 'Keep as Drafts' })
    const discard = setup({ ask: 'Discard Drafts' })
    const submit = setup({ ask: 'Submit Review…', pick: 'Comment', input: '' })

    expect(await settleDrafts(keep.env, keep.api, 7, 1)).toBe(true)
    expect(await settleDrafts(discard.env, discard.api, 7, 1)).toBe(true)
    expect(await settleDrafts(submit.env, submit.api, 7, 1)).toBe(true)
    expect(keep.api.discard).not.toHaveBeenCalled()
    expect(discard.api.discard).toHaveBeenCalled()
    expect(discard.asked).toHaveLength(1)
    expect(submit.api.submit).toHaveBeenCalledWith('comment', '')
  })

  test('keeps the review going when the question is dismissed', async () => {
    const { api, env } = setup({})

    expect(await settleDrafts(env, api, 7, 2)).toBe(false)
  })
})

describe('forgeAction', () => {
  test('offers to copy the text the forge refused', async () => {
    const copied: string[] = []
    const env = {
      ui: {
        progress: async () => {
          throw new Error('line outside the diff')
        },
        error: async (_text: string, ...actions: string[]) => actions[0],
        copy: async (text: string) => {
          copied.push(text)
        },
      },
    } as unknown as CommandEnv

    expect(await forgeAction(env, 'Add the comment', async () => undefined, 'my words')).toBe(false)
    expect(copied).toEqual(['my words'])
  })
})

describe('discardReview', () => {
  test('asks first', async () => {
    const { api, env } = setup({})

    expect(await discardReview(env, api, 7, 2)).toBe(false)
    expect(api.discard).not.toHaveBeenCalled()
  })
})
