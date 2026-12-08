import { z } from 'zod'
import { ForgeError, type ReviewThread } from './types'

export const MAX_THREAD_PAGES = 5

export const REVIEW_THREADS_QUERY = `query($owner: String!, $name: String!, $number: Int!, $after: String) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      headRefOid
      reviewThreads(first: 100, after: $after) {
        pageInfo { hasNextPage endCursor }
        nodes {
          id isResolved isOutdated path diffSide subjectType
          line startLine originalLine originalStartLine
          comments(first: 100) {
            pageInfo { hasNextPage }
            nodes { id body createdAt url author { login } }
          }
        }
      }
    }
  }
}`

const commentSchema = z.object({
  id: z.string(),
  body: z.string(),
  createdAt: z.string(),
  url: z.string().nullish(),
  author: z.object({ login: z.string() }).nullable(),
})

const threadSchema = z.object({
  id: z.string(),
  isResolved: z.boolean(),
  isOutdated: z.boolean(),
  path: z.string(),
  diffSide: z.enum(['LEFT', 'RIGHT']),
  subjectType: z.string().nullish(),
  line: z.number().nullable(),
  startLine: z.number().nullable(),
  originalLine: z.number().nullable(),
  originalStartLine: z.number().nullable(),
  comments: z.object({
    pageInfo: z.object({ hasNextPage: z.boolean() }).nullish(),
    nodes: z.array(commentSchema),
  }),
})

const threadsPageSchema = z.object({
  data: z.object({
    repository: z.object({
      pullRequest: z
        .object({
          headRefOid: z.string().nullish(),
          reviewThreads: z.object({
            pageInfo: z.object({ hasNextPage: z.boolean(), endCursor: z.string().nullable() }),
            nodes: z.array(threadSchema),
          }),
        })
        .nullable(),
    }),
  }),
})

export interface ThreadsPage {
  headSha: string | null
  threads: ReviewThread[]
  hasMoreComments: boolean
  next: string | null
}

function reviewThread(thread: z.infer<typeof threadSchema>): ReviewThread {
  const isFile = thread.subjectType === 'FILE'
  // An outdated thread has no line on the current head, only on the one it was written on.
  const isCurrent = thread.line !== null
  const line = isFile ? null : isCurrent ? thread.line : thread.originalLine
  const start = isCurrent ? thread.startLine : thread.originalStartLine
  const startLine = isFile ? null : (start ?? line)
  return {
    id: thread.id,
    path: thread.path,
    oldPath: null,
    side: thread.diffSide === 'LEFT' ? 'left' : 'right',
    startLine,
    line,
    isResolved: thread.isResolved,
    isOutdated: thread.isOutdated,
    comments: thread.comments.nodes.map((comment) => ({
      id: comment.id,
      author: comment.author?.login ?? null,
      body: comment.body,
      createdAt: comment.createdAt,
      url: comment.url ?? null,
    })),
  }
}

export function parseThreadsPage(body: unknown, number: number): ThreadsPage {
  const pull = threadsPageSchema.parse(body).data.repository.pullRequest
  if (!pull) {
    throw new ForgeError(`GitHub has no pull request #${number}`, 404)
  }
  const { pageInfo, nodes } = pull.reviewThreads
  return {
    headSha: pull.headRefOid ?? null,
    threads: nodes.map(reviewThread),
    hasMoreComments: nodes.some((node) => node.comments.pageInfo?.hasNextPage === true),
    next: pageInfo.hasNextPage ? pageInfo.endCursor : null,
  }
}
