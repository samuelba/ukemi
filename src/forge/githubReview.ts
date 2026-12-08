import { z } from 'zod'
import {
  ForgeError,
  REACTIONS,
  type FileViewState,
  type NewReviewThread,
  type PendingReviewApi,
  type Reaction,
  type ReactionKind,
  type ReviewThread,
  type ReviewVerdict,
} from './types'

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
            nodes {
              id body createdAt url state author { login }
              reactionGroups { content viewerHasReacted reactors { totalCount } }
            }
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
  state: z.string().nullish(),
  author: z.object({ login: z.string() }).nullable(),
  reactionGroups: z
    .array(
      z.object({
        content: z.string(),
        viewerHasReacted: z.boolean(),
        reactors: z.object({ totalCount: z.number() }),
      }),
    )
    .nullish(),
})

const REACTION_CONTENT: Record<ReactionKind, string> = {
  thumbsUp: 'THUMBS_UP',
  thumbsDown: 'THUMBS_DOWN',
  laugh: 'LAUGH',
  hooray: 'HOORAY',
  confused: 'CONFUSED',
  heart: 'HEART',
  rocket: 'ROCKET',
  eyes: 'EYES',
}

function reactionsOf(
  groups: z.infer<typeof commentSchema>['reactionGroups'],
): Reaction[] | undefined {
  if (!groups) {
    return undefined
  }
  return REACTIONS.flatMap((kind) => {
    const group = groups.find((each) => each.content === REACTION_CONTENT[kind])
    return group && group.reactors.totalCount > 0
      ? [{ kind, count: group.reactors.totalCount, isMine: group.viewerHasReacted }]
      : []
  })
}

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
      isDraft: comment.state === 'PENDING',
      reactions: reactionsOf(comment.reactionGroups),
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

const PENDING_REVIEW_QUERY = `query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      id
      reviews(states: PENDING, first: 1) { nodes { id } }
    }
  }
}`

const ADD_REVIEW = `mutation($pullRequestId: ID!, $event: PullRequestReviewEvent, $body: String) {
  addPullRequestReview(input: { pullRequestId: $pullRequestId, event: $event, body: $body }) {
    pullRequestReview { id }
  }
}`

const ADD_THREAD = `mutation($reviewId: ID!, $path: String!, $body: String!, $line: Int!, $side: DiffSide!, $startLine: Int, $startSide: DiffSide) {
  addPullRequestReviewThread(input: { pullRequestReviewId: $reviewId, path: $path, body: $body, line: $line, side: $side, startLine: $startLine, startSide: $startSide }) {
    thread { id }
  }
}`

const REPLY = `mutation($reviewId: ID!, $threadId: ID!, $body: String!) {
  addPullRequestReviewThreadReply(input: { pullRequestReviewId: $reviewId, pullRequestReviewThreadId: $threadId, body: $body }) {
    comment { id }
  }
}`

const EDIT_COMMENT = `mutation($id: ID!, $body: String!) {
  updatePullRequestReviewComment(input: { pullRequestReviewCommentId: $id, body: $body }) {
    pullRequestReviewComment { id }
  }
}`

const DELETE_COMMENT = `mutation($id: ID!) {
  deletePullRequestReviewComment(input: { id: $id }) { clientMutationId }
}`

const SUBMIT_REVIEW = `mutation($reviewId: ID!, $event: PullRequestReviewEvent!, $body: String) {
  submitPullRequestReview(input: { pullRequestReviewId: $reviewId, event: $event, body: $body }) {
    pullRequestReview { id }
  }
}`

const DELETE_REVIEW = `mutation($reviewId: ID!) {
  deletePullRequestReview(input: { pullRequestReviewId: $reviewId }) { clientMutationId }
}`

const RESOLVE_THREAD = `mutation($threadId: ID!) {
  resolveReviewThread(input: { threadId: $threadId }) { thread { id } }
}`

const UNRESOLVE_THREAD = `mutation($threadId: ID!) {
  unresolveReviewThread(input: { threadId: $threadId }) { thread { id } }
}`

const ADD_REACTION = `mutation($subjectId: ID!, $content: ReactionContent!) {
  addReaction(input: { subjectId: $subjectId, content: $content }) { clientMutationId }
}`

const REMOVE_REACTION = `mutation($subjectId: ID!, $content: ReactionContent!) {
  removeReaction(input: { subjectId: $subjectId, content: $content }) { clientMutationId }
}`

const pendingReviewSchema = z.object({
  data: z.object({
    repository: z.object({
      pullRequest: z
        .object({
          id: z.string(),
          reviews: z.object({ nodes: z.array(z.object({ id: z.string() })) }),
        })
        .nullable(),
    }),
  }),
})

const addedReviewSchema = z.object({
  data: z.object({
    addPullRequestReview: z.object({ pullRequestReview: z.object({ id: z.string() }) }),
  }),
})

const EVENTS: Record<ReviewVerdict, string> = {
  comment: 'COMMENT',
  approve: 'APPROVE',
  requestChanges: 'REQUEST_CHANGES',
}

// Runs a GraphQL document. With `inRepository`, the owner and name of the repository are added.
export type GithubGraphql = (
  query: string,
  variables: Record<string, unknown>,
  inRepository?: boolean,
) => Promise<unknown>

// The pending review lives on GitHub: it is looked up on each change, and started by the first.
export class GithubPendingReview implements PendingReviewApi {
  readonly verdicts: readonly ReviewVerdict[] = ['comment', 'approve', 'requestChanges']

  // GitHub allows one pending review per user: two comments at once must not both start one.
  private starting: Promise<string> | null = null

  constructor(
    private readonly graphql: GithubGraphql,
    private readonly number: number,
  ) {}

  private async pending(): Promise<{ pullRequestId: string; reviewId: string | null }> {
    const pull = pendingReviewSchema.parse(
      await this.graphql(PENDING_REVIEW_QUERY, { number: this.number }, true),
    ).data.repository.pullRequest
    if (!pull) {
      throw new ForgeError(`GitHub has no pull request #${this.number}`, 404)
    }
    return { pullRequestId: pull.id, reviewId: pull.reviews.nodes[0]?.id ?? null }
  }

  private reviewId(): Promise<string> {
    this.starting ??= this.findOrStart().finally(() => {
      this.starting = null
    })
    return this.starting
  }

  private async findOrStart(): Promise<string> {
    const { pullRequestId, reviewId } = await this.pending()
    if (reviewId) {
      return reviewId
    }
    const added = await this.graphql(ADD_REVIEW, { pullRequestId, event: null, body: null })
    return addedReviewSchema.parse(added).data.addPullRequestReview.pullRequestReview.id
  }

  async addThread(thread: NewReviewThread): Promise<void> {
    const isLeft = thread.side === 'left'
    const lineOf = (point: NewReviewThread['start']) => (isLeft ? point.oldLine : point.newLine)
    const line = lineOf(thread.end)
    const startLine = lineOf(thread.start)
    if (line === null || startLine === null) {
      throw new Error('the comment is not on a line of its side of the diff')
    }
    const side = isLeft ? 'LEFT' : 'RIGHT'
    const isMultiLine = startLine !== line
    await this.graphql(ADD_THREAD, {
      reviewId: await this.reviewId(),
      path: thread.path,
      body: thread.body,
      line,
      side,
      startLine: isMultiLine ? startLine : null,
      startSide: isMultiLine ? side : null,
    })
  }

  async reply(threadId: string, body: string): Promise<void> {
    await this.graphql(REPLY, { reviewId: await this.reviewId(), threadId, body })
  }

  async editDraft(commentId: string, body: string): Promise<void> {
    await this.graphql(EDIT_COMMENT, { id: commentId, body })
  }

  async deleteDraft(commentId: string): Promise<void> {
    await this.graphql(DELETE_COMMENT, { id: commentId })
  }

  async submit(verdict: ReviewVerdict, body: string): Promise<void> {
    const { pullRequestId, reviewId } = await this.pending()
    const event = EVENTS[verdict]
    const text = body.trim() ? body : null
    await (reviewId
      ? this.graphql(SUBMIT_REVIEW, { reviewId, event, body: text })
      : this.graphql(ADD_REVIEW, { pullRequestId, event, body: text }))
  }

  async discard(): Promise<void> {
    const { reviewId } = await this.pending()
    if (reviewId) {
      await this.graphql(DELETE_REVIEW, { reviewId })
    }
  }

  async setResolved(threadId: string, isResolved: boolean): Promise<void> {
    await this.graphql(isResolved ? RESOLVE_THREAD : UNRESOLVE_THREAD, { threadId })
  }

  async setReaction(commentId: string, kind: ReactionKind, isOn: boolean): Promise<void> {
    await this.graphql(isOn ? ADD_REACTION : REMOVE_REACTION, {
      subjectId: commentId,
      content: REACTION_CONTENT[kind],
    })
  }
}

export const MAX_FILE_PAGES = 30

export const VIEWED_FILES_QUERY = `query($owner: String!, $name: String!, $number: Int!, $after: String) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      files(first: 100, after: $after) {
        pageInfo { hasNextPage endCursor }
        nodes { path viewerViewedState }
      }
    }
  }
}`

export const PULL_ID_QUERY = `query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) { pullRequest(number: $number) { id } }
}`

export const MARK_VIEWED = `mutation($pullRequestId: ID!, $path: String!) {
  markFileAsViewed(input: { pullRequestId: $pullRequestId, path: $path }) { clientMutationId }
}`

export const UNMARK_VIEWED = `mutation($pullRequestId: ID!, $path: String!) {
  unmarkFileAsViewed(input: { pullRequestId: $pullRequestId, path: $path }) { clientMutationId }
}`

const viewedPageSchema = z.object({
  data: z.object({
    repository: z.object({
      pullRequest: z
        .object({
          files: z
            .object({
              pageInfo: z.object({ hasNextPage: z.boolean(), endCursor: z.string().nullable() }),
              nodes: z.array(z.object({ path: z.string(), viewerViewedState: z.string() })),
            })
            .nullable(),
        })
        .nullable(),
    }),
  }),
})

const pullIdSchema = z.object({
  data: z.object({
    repository: z.object({ pullRequest: z.object({ id: z.string() }).nullable() }),
  }),
})

const VIEW_STATES: Record<string, FileViewState> = {
  VIEWED: 'viewed',
  DISMISSED: 'dismissed',
}

export function parseViewedPage(
  body: unknown,
  number: number,
): { states: Array<[string, FileViewState]>; next: string | null } {
  const pull = viewedPageSchema.parse(body).data.repository.pullRequest
  if (!pull) {
    throw new ForgeError(`GitHub has no pull request #${number}`, 404)
  }
  const files = pull.files
  return {
    states: (files?.nodes ?? []).map((file) => [
      file.path,
      VIEW_STATES[file.viewerViewedState] ?? 'unviewed',
    ]),
    next: files?.pageInfo.hasNextPage ? files.pageInfo.endCursor : null,
  }
}

export function parsePullId(body: unknown, number: number): string {
  const pull = pullIdSchema.parse(body).data.repository.pullRequest
  if (!pull) {
    throw new ForgeError(`GitHub has no pull request #${number}`, 404)
  }
  return pull.id
}
