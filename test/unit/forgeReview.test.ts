import { describe, expect, test } from 'vitest'
import { GithubClient } from '../../src/forge/github'
import { MAX_THREAD_PAGES, parseThreadsPage } from '../../src/forge/githubReview'
import { GitlabClient } from '../../src/forge/gitlab'
import {
  DISCUSSIONS_PER_PAGE,
  gitlabPosition,
  reactionsOfAwards,
  reviewThreadsOf,
} from '../../src/forge/gitlabReview'
import type { HttpFetch } from '../../src/forge/types'

function respondWith(respond: (url: string, body: unknown) => unknown, urls: string[] = []) {
  const fetch: HttpFetch = async (url, init) => {
    urls.push(url)
    const body = typeof init.body === 'string' ? JSON.parse(init.body) : null
    return new Response(JSON.stringify(respond(url, body)), { status: 200 })
  }
  return fetch
}

function githubThread(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'T1',
    isResolved: false,
    isOutdated: false,
    path: 'src/a.ts',
    diffSide: 'RIGHT',
    subjectType: 'LINE',
    line: 12,
    startLine: null,
    originalLine: 10,
    originalStartLine: null,
    comments: {
      nodes: [
        {
          id: 'C1',
          body: 'Why?',
          createdAt: '2026-01-02T03:04:05Z',
          url: 'https://github.com/o/r/pull/7#discussion_r1',
          author: { login: 'alice' },
        },
      ],
    },
    ...overrides,
  }
}

function githubPage(nodes: unknown[], next: string | null = null) {
  return {
    data: {
      repository: {
        pullRequest: {
          headRefOid: 'h'.repeat(40),
          reviewThreads: {
            pageInfo: { hasNextPage: next !== null, endCursor: next },
            nodes,
          },
        },
      },
    },
  }
}

describe('GitHub review threads', () => {
  test('reads a line thread with its comments', () => {
    const { threads, next } = parseThreadsPage(githubPage([githubThread()]), 7)

    expect(next).toBeNull()
    expect(threads).toEqual([
      {
        id: 'T1',
        path: 'src/a.ts',
        oldPath: null,
        side: 'right',
        startLine: 12,
        line: 12,
        isResolved: false,
        isOutdated: false,
        comments: [
          {
            id: 'C1',
            author: 'alice',
            body: 'Why?',
            createdAt: '2026-01-02T03:04:05Z',
            url: 'https://github.com/o/r/pull/7#discussion_r1',
            isDraft: false,
          },
        ],
      },
    ])
  })

  test("reads each comment's reactions, leaving out those nobody gave", () => {
    const thread = githubThread({
      comments: {
        nodes: [
          {
            id: 'C1',
            body: 'Nice',
            createdAt: '2026-01-02T03:04:05Z',
            author: { login: 'alice' },
            reactionGroups: [
              { content: 'THUMBS_UP', viewerHasReacted: true, reactors: { totalCount: 2 } },
              { content: 'HEART', viewerHasReacted: false, reactors: { totalCount: 0 } },
              { content: 'ROCKET', viewerHasReacted: false, reactors: { totalCount: 1 } },
            ],
          },
        ],
      },
    })

    const { threads } = parseThreadsPage(githubPage([thread]), 7)

    expect(threads[0]?.comments[0]?.reactions).toEqual([
      { kind: 'thumbsUp', count: 2, isMine: true },
      { kind: 'rocket', count: 1, isMine: false },
    ])
  })

  test('marks the comments of the pending review as drafts', () => {
    const [thread] = parseThreadsPage(
      githubPage([
        githubThread({
          comments: {
            nodes: [
              { id: 'C1', body: 'a', createdAt: '', author: null, state: 'SUBMITTED' },
              { id: 'C2', body: 'b', createdAt: '', author: null, state: 'PENDING' },
            ],
          },
        }),
      ]),
      7,
    ).threads

    expect(thread?.comments.map((comment) => comment.isDraft)).toEqual([false, true])
  })

  test('keeps the original lines of an outdated thread and drops the lines of a file thread', () => {
    const { threads } = parseThreadsPage(
      githubPage([
        githubThread({
          isOutdated: true,
          diffSide: 'LEFT',
          line: null,
          originalLine: 9,
          originalStartLine: 7,
        }),
        githubThread({ id: 'T2', subjectType: 'FILE', line: null, originalLine: null }),
        githubThread({ id: 'T3', startLine: 10, comments: { nodes: [] } }),
      ]),
      7,
    )

    expect(threads.map(({ side, startLine, line }) => ({ side, startLine, line }))).toEqual([
      { side: 'left', startLine: 7, line: 9 },
      { side: 'right', startLine: null, line: null },
      { side: 'right', startLine: 10, line: 12 },
    ])
  })

  test('never pairs a current line with an original start line', () => {
    const { threads } = parseThreadsPage(
      githubPage([githubThread({ line: 12, startLine: null, originalStartLine: 3 })]),
      7,
    )

    expect(threads[0]).toMatchObject({ startLine: 12, line: 12 })
  })

  test('tells when a thread has more comments than were read', () => {
    const page = parseThreadsPage(
      githubPage([githubThread({ comments: { pageInfo: { hasNextPage: true }, nodes: [] } })]),
      7,
    )

    expect(page.hasMoreComments).toBe(true)
  })

  test('reports a missing pull request', () => {
    expect(() => parseThreadsPage({ data: { repository: { pullRequest: null } } }, 99)).toThrow(
      /no pull request #99/,
    )
  })

  test('tells when there are more pages of threads than it reads', async () => {
    let page = 0
    const client = new GithubClient(
      'github.com',
      'o/r',
      't',
      respondWith(() => githubPage([githubThread({ id: `T${page++}` })], `c${page}`)),
    )

    const result = await client.reviewThreads(7)

    expect(result.isTruncated).toBe(true)
    expect(result.threads).toHaveLength(MAX_THREAD_PAGES)
  })

  test('follows the pages of threads', async () => {
    const cursors: unknown[] = []
    const client = new GithubClient(
      'github.com',
      'o/r',
      't',
      respondWith((_url, body) => {
        const after = (body as { variables: { after: string | null } }).variables.after
        cursors.push(after)
        return after === null
          ? githubPage([githubThread()], 'c1')
          : githubPage([githubThread({ id: 'T2' })])
      }),
    )

    const { headSha, threads, isTruncated } = await client.reviewThreads(7)

    expect(threads.map((thread) => thread.id)).toEqual(['T1', 'T2'])
    expect(cursors).toEqual([null, 'c1'])
    expect(headSha).toBe('h'.repeat(40))
    expect(isTruncated).toBe(false)
  })
})

function note(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 11,
    body: 'Rename this',
    created_at: '2026-01-02T03:04:05Z',
    system: false,
    resolvable: true,
    resolved: false,
    author: { username: 'carol' },
    position: {
      position_type: 'text',
      old_path: 'src/old.ts',
      new_path: 'src/a.ts',
      old_line: null,
      new_line: 5,
      head_sha: 'h1',
    },
    ...overrides,
  }
}

const MR_URL = 'https://gitlab.com/g/r/-/merge_requests/3'

describe('GitLab review threads', () => {
  test('reads a diff discussion on the new side', () => {
    const [thread] = reviewThreadsOf([{ id: 'D1', notes: [note()] }] as never, 'h1', MR_URL)

    expect(thread).toEqual({
      id: 'D1',
      path: 'src/a.ts',
      oldPath: 'src/old.ts',
      side: 'right',
      startLine: 5,
      line: 5,
      isResolved: false,
      isOutdated: false,
      comments: [
        {
          id: '11',
          author: 'carol',
          body: 'Rename this',
          createdAt: '2026-01-02T03:04:05Z',
          url: `${MR_URL}#note_11`,
          isDraft: false,
        },
      ],
    })
  })

  test('reads old-side, multi-line, file, resolved and outdated discussions', () => {
    const threads = reviewThreadsOf(
      [
        {
          id: 'old',
          notes: [
            note({
              position: {
                old_path: 'a',
                new_path: 'a',
                old_line: 4,
                new_line: null,
                head_sha: 'h1',
              },
            }),
          ],
        },
        {
          id: 'range',
          notes: [
            note({
              position: {
                old_path: 'a',
                new_path: 'a',
                new_line: 9,
                head_sha: 'h0',
                line_range: { start: { new_line: 6 }, end: { new_line: 9 } },
              },
              resolved: true,
            }),
          ],
        },
        {
          id: 'file',
          notes: [note({ position: { position_type: 'file', old_path: 'a', new_path: 'a' } })],
        },
      ] as never,
      'h1',
      MR_URL,
    )

    expect(
      threads.map(({ id, side, startLine, line, isResolved, isOutdated }) => ({
        id,
        side,
        startLine,
        line,
        isResolved,
        isOutdated,
      })),
    ).toEqual([
      { id: 'old', side: 'left', startLine: 4, line: 4, isResolved: false, isOutdated: false },
      { id: 'range', side: 'right', startLine: 6, line: 9, isResolved: true, isOutdated: true },
      {
        id: 'file',
        side: 'right',
        startLine: null,
        line: null,
        isResolved: false,
        isOutdated: false,
      },
    ])
  })

  test('skips image comments and puts a position without lines on the new side', () => {
    const threads = reviewThreadsOf(
      [
        { id: 'image', notes: [note({ position: { position_type: 'image', new_path: 'a.png' } })] },
        { id: 'bare', notes: [note({ position: { position_type: 'text', new_path: 'a' } })] },
      ] as never,
      'h1',
      MR_URL,
    )

    expect(threads.map(({ id, side, line }) => ({ id, side, line }))).toEqual([
      { id: 'bare', side: 'right', line: null },
    ])
  })

  test('skips general comments and system notes', () => {
    const threads = reviewThreadsOf(
      [
        { id: 'general', notes: [note({ position: null })] },
        { id: 'system', notes: [note({ system: true })] },
        { id: 'mixed', notes: [note({ system: true }), note({ id: 12 })] },
      ] as never,
      'h1',
      MR_URL,
    )

    expect(threads.map((thread) => [thread.id, thread.comments.length])).toEqual([['mixed', 1]])
  })

  test("counts a note's award emoji as reactions, marking the user's own", () => {
    const awards = [
      { id: 1, name: 'thumbsup', user: { id: 5 } },
      { id: 2, name: 'tada', user: { id: 9 } },
      { id: 3, name: 'fire', user: { id: 9 } },
      { id: 4, name: 'thumbsup', user: { id: 9 } },
    ]

    expect(reactionsOfAwards(awards, 5)).toEqual([
      { kind: 'thumbsUp', count: 2, isMine: true },
      { kind: 'hooray', count: 1, isMine: false },
    ])
    expect(reactionsOfAwards(awards, null)[0]).toEqual({
      kind: 'thumbsUp',
      count: 2,
      isMine: false,
    })
  })

  test('reads the award emoji of each note with the discussions', async () => {
    const urls: string[] = []
    const client = new GitlabClient(
      'gitlab.com',
      'g/r',
      't',
      respondWith((url) => {
        if (url.endsWith('/merge_requests/3')) {
          return {
            iid: 3,
            title: 'Fix',
            web_url: MR_URL,
            state: 'opened',
            source_branch: 'fix',
            target_branch: 'main',
            source_project_id: 1,
            target_project_id: 1,
            sha: 'h1',
          }
        }
        if (url.endsWith('/api/v4/user')) {
          return { id: 5 }
        }
        if (url.includes('/notes/11/award_emoji')) {
          return [{ id: 1, name: 'heart', user: { id: 5 } }]
        }
        if (url.includes('/draft_notes')) {
          return []
        }
        return [{ id: 'D1', notes: [note()] }]
      }, urls),
    )

    const { threads } = await client.reviewThreads(3)

    expect(threads[0]?.comments[0]?.reactions).toEqual([{ kind: 'heart', count: 1, isMine: true }])
    expect(urls.filter((url) => url.includes('/award_emoji'))).toEqual([
      'https://gitlab.com/api/v4/projects/g%2Fr/merge_requests/3/notes/11/award_emoji?per_page=100',
    ])
  })

  test('asks for the user once and keeps award emoji until a reaction changes', async () => {
    const urls: string[] = []
    const client = new GitlabClient(
      'gitlab.com',
      'g/r',
      't',
      respondWith((url) => {
        if (url.endsWith('/merge_requests/3')) {
          return {
            iid: 3,
            title: 'Fix',
            web_url: MR_URL,
            state: 'opened',
            source_branch: 'fix',
            target_branch: 'main',
            source_project_id: 1,
            target_project_id: 1,
            sha: 'h1',
          }
        }
        if (url.endsWith('/api/v4/user')) {
          return { id: 5 }
        }
        if (url.includes('/award_emoji') || url.includes('/draft_notes')) {
          return []
        }
        return [{ id: 'D1', notes: [note()] }]
      }, urls),
    )
    const count = (part: string) => urls.filter((url) => url.includes(part)).length

    await client.reviewThreads(3)
    await client.reviewThreads(3)
    expect(count('/api/v4/user')).toBe(1)
    expect(count('/notes/11/award_emoji')).toBe(1)

    await client.pendingReview(3).setReaction('11', 'heart', true)
    await client.reviewThreads(3)
    expect(count('/notes/11/award_emoji?')).toBe(2)
  })

  test('reads the discussions page by page against the request head', async () => {
    const urls: string[] = []
    const full = Array.from({ length: DISCUSSIONS_PER_PAGE }, (_, index) => ({
      id: `D${index}`,
      notes: [note({ id: index })],
    }))
    const client = new GitlabClient(
      'gitlab.com',
      'g/r',
      't',
      respondWith((url) => {
        if (url.endsWith('/merge_requests/3')) {
          return {
            iid: 3,
            title: 'Fix',
            web_url: MR_URL,
            state: 'opened',
            source_branch: 'fix',
            target_branch: 'main',
            source_project_id: 1,
            target_project_id: 1,
            sha: 'h2',
          }
        }
        if (url.includes('/draft_notes')) {
          return []
        }
        return /[?&]page=1$/.test(url) ? full : [{ id: 'last', notes: [note()] }]
      }, urls),
    )

    const { headSha, threads, isTruncated } = await client.reviewThreads(3)

    expect(headSha).toBe('h2')
    expect(isTruncated).toBe(false)
    expect(threads).toHaveLength(DISCUSSIONS_PER_PAGE + 1)
    expect(threads.every((thread) => thread.isOutdated)).toBe(true)
    expect(urls.filter((url) => url.includes('/discussions'))).toHaveLength(2)
  })
})

describe('gitlabPosition', () => {
  const refs = { base_sha: 'b', head_sha: 'h', start_sha: 's' }
  const point = (newLine: number) => ({ oldLine: null, newLine, oldIndex: 3, newIndex: newLine })

  test('sends a line range only for threads over several lines', () => {
    const thread = { path: 'a.ts', oldPath: 'a.ts', side: 'right' as const, body: 'x' }
    const single = gitlabPosition({ ...thread, start: point(5), end: point(5) }, refs)
    const multi = gitlabPosition({ ...thread, start: point(5), end: point(7) }, refs)

    expect(single).not.toHaveProperty('line_range')
    expect(single).toMatchObject({ new_line: 5 })
    expect(multi).toMatchObject({
      new_line: 7,
      line_range: { start: { new_line: 5 }, end: { new_line: 7 } },
    })
  })
})
