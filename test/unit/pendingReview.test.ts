import { createHash } from 'node:crypto'
import { describe, expect, test } from 'vitest'
import { GithubClient } from '../../src/forge/github'
import { GitlabClient } from '../../src/forge/gitlab'
import { withDrafts } from '../../src/forge/gitlabReview'
import type { DiffPoint, HttpFetch, NewReviewThread, ReviewThread } from '../../src/forge/types'

interface Call {
  url: string
  method: string
  body: Record<string, unknown> | null
}

function recording(respond: (call: Call) => unknown, calls: Call[]): HttpFetch {
  return async (url, init) => {
    const call: Call = {
      url,
      method: init.method ?? 'GET',
      body: typeof init.body === 'string' ? JSON.parse(init.body) : null,
    }
    calls.push(call)
    return new Response(JSON.stringify(respond(call) ?? {}), { status: 200 })
  }
}

const ADDED: DiffPoint = { oldLine: null, newLine: 8, oldIndex: 7, newIndex: 8 }
const CONTEXT: DiffPoint = { oldLine: 5, newLine: 6, oldIndex: 5, newIndex: 6 }

function newThread(overrides: Partial<NewReviewThread> = {}): NewReviewThread {
  return {
    path: 'src/a.ts',
    oldPath: 'src/old.ts',
    side: 'right',
    start: ADDED,
    end: ADDED,
    body: 'Why?',
    ...overrides,
  }
}

describe('GitHub pending review', () => {
  function github(reviewId: string | null, calls: Call[]) {
    const respond = (call: Call) => {
      const query = String(call.body?.query)
      if (query.includes('reviews(states: PENDING')) {
        return {
          data: {
            repository: {
              pullRequest: { id: 'PR1', reviews: { nodes: reviewId ? [{ id: reviewId }] : [] } },
            },
          },
        }
      }
      if (query.includes('addPullRequestReview(')) {
        return { data: { addPullRequestReview: { pullRequestReview: { id: 'NEW' } } } }
      }
      return { data: {} }
    }
    return new GithubClient('github.com', 'o/r', 't', recording(respond, calls)).pendingReview(7)
  }

  function mutations(calls: Call[]) {
    return calls
      .filter((call) => String(call.body?.query).startsWith('mutation'))
      .map((call) => ({
        name: /\{\s*(\w+)\(/.exec(String(call.body?.query))?.[1],
        variables: call.body?.variables,
      }))
  }

  test('starts a pending review for the first comment, on one line', async () => {
    const calls: Call[] = []

    await github(null, calls).addThread(newThread())

    expect(calls[0]?.body?.variables).toEqual({ owner: 'o', name: 'r', number: 7 })
    expect(mutations(calls)).toEqual([
      {
        name: 'addPullRequestReview',
        variables: { pullRequestId: 'PR1', event: null, body: null },
      },
      {
        name: 'addPullRequestReviewThread',
        variables: {
          reviewId: 'NEW',
          path: 'src/a.ts',
          body: 'Why?',
          line: 8,
          side: 'RIGHT',
          startLine: null,
          startSide: null,
        },
      },
    ])
  })

  test('starts one pending review for two comments at once', async () => {
    const calls: Call[] = []
    const review = github(null, calls)

    await Promise.all([review.addThread(newThread()), review.reply('T1', 'Agreed')])

    expect(mutations(calls).map((mutation) => mutation.name)).toEqual([
      'addPullRequestReview',
      'addPullRequestReviewThread',
      'addPullRequestReviewThreadReply',
    ])
  })

  test('adds a multi-line comment on the old side to the pending review', async () => {
    const calls: Call[] = []
    const removed: DiffPoint = { oldLine: 7, newLine: null, oldIndex: 7, newIndex: 7 }

    await github('R1', calls).addThread(newThread({ side: 'left', start: CONTEXT, end: removed }))

    expect(mutations(calls)).toEqual([
      {
        name: 'addPullRequestReviewThread',
        variables: expect.objectContaining({
          reviewId: 'R1',
          line: 7,
          side: 'LEFT',
          startLine: 5,
          startSide: 'LEFT',
        }),
      },
    ])
  })

  test('refuses a line that is not on the side of the comment', async () => {
    await expect(github('R1', []).addThread(newThread({ side: 'left' }))).rejects.toThrow(
      /not on a line of its side/,
    )
  })

  test('replies, edits, deletes and resolves', async () => {
    const calls: Call[] = []
    const review = github('R1', calls)

    await review.reply('T1', 'Agreed')
    await review.editDraft('C1', 'Changed')
    await review.deleteDraft('C2')
    await review.setResolved('T1', true)
    await review.setResolved('T1', false)

    expect(mutations(calls)).toEqual([
      {
        name: 'addPullRequestReviewThreadReply',
        variables: { reviewId: 'R1', threadId: 'T1', body: 'Agreed' },
      },
      { name: 'updatePullRequestReviewComment', variables: { id: 'C1', body: 'Changed' } },
      { name: 'deletePullRequestReviewComment', variables: { id: 'C2' } },
      { name: 'resolveReviewThread', variables: { threadId: 'T1' } },
      { name: 'unresolveReviewThread', variables: { threadId: 'T1' } },
    ])
  })

  test('adds and takes back a reaction', async () => {
    const calls: Call[] = []
    const review = github('R1', calls)

    await review.setReaction('C1', 'hooray', true)
    await review.setReaction('C1', 'thumbsDown', false)

    expect(mutations(calls)).toEqual([
      { name: 'addReaction', variables: { subjectId: 'C1', content: 'HOORAY' } },
      { name: 'removeReaction', variables: { subjectId: 'C1', content: 'THUMBS_DOWN' } },
    ])
  })

  test('submits the pending review, or a new one without comments', async () => {
    const calls: Call[] = []

    await github('R1', calls).submit('requestChanges', 'Needs tests')
    await github(null, calls).submit('approve', '  ')

    expect(mutations(calls)).toEqual([
      {
        name: 'submitPullRequestReview',
        variables: { reviewId: 'R1', event: 'REQUEST_CHANGES', body: 'Needs tests' },
      },
      {
        name: 'addPullRequestReview',
        variables: { pullRequestId: 'PR1', event: 'APPROVE', body: null },
      },
    ])
  })

  test('discards the pending review when there is one', async () => {
    const calls: Call[] = []

    await github('R1', calls).discard()
    await github(null, calls).discard()

    expect(mutations(calls)).toEqual([
      { name: 'deletePullRequestReview', variables: { reviewId: 'R1' } },
    ])
  })
})

const MR = 'https://gitlab.com/api/v4/projects/g%2Fr/merge_requests/3'
const REFS = { base_sha: 'b', head_sha: 'h', start_sha: 's' }

describe('GitLab pending review', () => {
  function gitlab(calls: Call[], drafts: unknown[] = [], refs: unknown = REFS) {
    const respond = (call: Call) => {
      if (call.url === MR) {
        return { diff_refs: refs }
      }
      if (call.method === 'GET' && call.url.includes('/draft_notes')) {
        return drafts
      }
      return {}
    }
    return new GitlabClient('gitlab.com', 'g/r', 't', recording(respond, calls)).pendingReview(3)
  }

  function writes(calls: Call[]) {
    return calls
      .filter((call) => call.method !== 'GET')
      .map((call) => ({ method: call.method, path: call.url.slice(MR.length), body: call.body }))
  }

  test('adds a draft note at a line of the diff', async () => {
    const calls: Call[] = []

    await gitlab(calls).addThread(newThread())

    expect(writes(calls)).toEqual([
      {
        method: 'POST',
        path: '/draft_notes',
        body: {
          note: 'Why?',
          position: {
            position_type: 'text',
            base_sha: 'b',
            start_sha: 's',
            head_sha: 'h',
            old_path: 'src/old.ts',
            new_path: 'src/a.ts',
            new_line: 8,
          },
        },
      },
    ])
  })

  test('gives a multi-line draft its line range, with both numbers of a context line', async () => {
    const calls: Call[] = []
    const hash = createHash('sha1').update('src/a.ts').digest('hex')

    await gitlab(calls).addThread(newThread({ start: CONTEXT, end: ADDED }))

    expect(writes(calls)[0]?.body?.position).toMatchObject({
      new_line: 8,
      line_range: {
        start: { line_code: `${hash}_5_6`, type: 'old', old_line: 5, new_line: 6 },
        end: { line_code: `${hash}_7_8`, type: 'new', new_line: 8 },
      },
    })
  })

  test('refuses a draft before GitLab has the diff', async () => {
    await expect(gitlab([], [], null).addThread(newThread())).rejects.toThrow(/not computed/)
  })

  test('replies, edits, deletes and resolves', async () => {
    const calls: Call[] = []
    const review = gitlab(calls)

    await review.reply('D1', 'Agreed')
    await review.editDraft('5', 'Changed')
    await review.deleteDraft('6')
    await review.setResolved('D1', true)

    expect(writes(calls)).toEqual([
      {
        method: 'POST',
        path: '/draft_notes',
        body: { note: 'Agreed', in_reply_to_discussion_id: 'D1' },
      },
      { method: 'PUT', path: '/draft_notes/5', body: { note: 'Changed' } },
      { method: 'DELETE', path: '/draft_notes/6', body: null },
      { method: 'PUT', path: '/discussions/D1?resolved=true', body: null },
    ])
  })

  test("awards an emoji, and takes back only the user's own", async () => {
    const calls: Call[] = []
    const respond = (call: Call) => {
      if (call.url.endsWith('/api/v4/user')) {
        return { id: 5 }
      }
      if (call.method === 'GET' && call.url.includes('/notes/11/award_emoji')) {
        return [
          { id: 1, name: 'eyes', user: { id: 9 } },
          { id: 2, name: 'eyes', user: { id: 5 } },
        ]
      }
      return {}
    }
    const review = new GitlabClient(
      'gitlab.com',
      'g/r',
      't',
      recording(respond, calls),
    ).pendingReview(3)

    await review.setReaction('11', 'laugh', true)
    await review.setReaction('11', 'eyes', false)

    expect(writes(calls)).toEqual([
      { method: 'POST', path: '/notes/11/award_emoji', body: { name: 'laughing' } },
      { method: 'DELETE', path: '/notes/11/award_emoji/2', body: null },
    ])
  })

  test('approves, then publishes the drafts and the summary', async () => {
    const calls: Call[] = []

    await gitlab(calls, [{ id: 1, note: 'x' }]).submit('approve', 'Looks good')

    expect(writes(calls).map(({ method, path }) => `${method} ${path}`)).toEqual([
      'POST /approve',
      'POST /draft_notes/bulk_publish',
      'POST /notes',
    ])
  })

  test('refuses to submit a review with nothing in it', async () => {
    await expect(gitlab([]).submit('comment', ' ')).rejects.toThrow(/no comments/)
  })

  test('discards every draft', async () => {
    const calls: Call[] = []

    await gitlab(calls, [
      { id: 1, note: 'x' },
      { id: 2, note: 'y' },
    ]).discard()

    expect(writes(calls).map(({ method, path }) => `${method} ${path}`)).toEqual([
      'DELETE /draft_notes/1',
      'DELETE /draft_notes/2',
    ])
  })

  test('discards drafts past the first page', async () => {
    const calls: Call[] = []
    let left = 150
    const respond = (call: Call) => {
      if (call.method === 'GET' && call.url.includes('/draft_notes')) {
        return Array.from({ length: Math.min(left, 100) }, (_, index) => ({ id: index, note: 'x' }))
      }
      if (call.method === 'DELETE') {
        left -= 1
      }
      return {}
    }

    await new GitlabClient('gitlab.com', 'g/r', 't', recording(respond, calls))
      .pendingReview(3)
      .discard()

    expect(calls.filter((call) => call.method === 'DELETE')).toHaveLength(150)
  })
})

describe('GitLab drafts in threads', () => {
  const thread: ReviewThread = {
    id: 'D1',
    path: 'a',
    oldPath: 'a',
    side: 'right',
    startLine: 1,
    line: 1,
    isResolved: false,
    isOutdated: false,
    comments: [],
  }

  test('adds a reply to its thread and makes a thread of a draft with a position', () => {
    const threads = withDrafts(
      [thread],
      [
        { id: 1, note: 'reply', discussion_id: 'D1' },
        {
          id: 2,
          note: 'new',
          position: { position_type: 'text', old_path: 'b', new_path: 'b', new_line: 4 },
        },
        { id: 3, note: 'general' },
      ],
      'h',
    )

    expect(threads.map(({ id, line, comments }) => ({ id, line, comments }))).toEqual([
      {
        id: 'D1',
        line: 1,
        comments: [
          { id: '1', author: null, body: 'reply', createdAt: '', url: null, isDraft: true },
        ],
      },
      {
        id: 'draft-2',
        line: 4,
        comments: [{ id: '2', author: null, body: 'new', createdAt: '', url: null, isDraft: true }],
      },
    ])
  })
})

describe('GitLab review threads with drafts', () => {
  test('reads the drafts with the discussions, and none from an instance without them', async () => {
    const mr = {
      iid: 3,
      title: 'Fix',
      web_url: 'https://gitlab.com/g/r/-/merge_requests/3',
      state: 'opened',
      source_branch: 'fix',
      target_branch: 'main',
      target_project_id: 1,
      sha: 'h',
    }
    const draft = {
      id: 9,
      note: 'new',
      position: { position_type: 'text', old_path: 'b', new_path: 'b', new_line: 4 },
    }
    const client = (draftStatus: number) =>
      new GitlabClient('gitlab.com', 'g/r', 't', async (url) => {
        if (url.includes('/draft_notes')) {
          return new Response(JSON.stringify(draftStatus === 200 ? [draft] : {}), {
            status: draftStatus,
          })
        }
        return new Response(JSON.stringify(url.endsWith('/merge_requests/3') ? mr : []))
      })

    expect((await client(200).reviewThreads(3)).threads.map((t) => t.id)).toEqual(['draft-9'])
    expect((await client(404).reviewThreads(3)).threads).toEqual([])
    await expect(client(500).reviewThreads(3)).rejects.toThrow(/HTTP 500/)
  })
})
