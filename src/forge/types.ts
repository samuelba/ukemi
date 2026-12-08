import type { CommitCi, ForgeKind, RequestBadge } from '../../shared/protocol'

export type MergeMethod = 'merge' | 'squash' | 'rebase'
export type MergeOutcome = 'merged' | 'enqueued'

export interface CreateRequestInput {
  head: string
  base: string
  title: string
  body: string
  isDraft: boolean
}

export type NativeStackResult = 'created' | 'extended' | 'unchanged' | 'unavailable' | 'diverged'

export interface OpenRequest {
  number: number
  title: string
  url: string
  author: string | null
  isDraft: boolean
  headBranch: string
  baseBranch: string
  isFork: boolean
}

export interface HeadRepository {
  projectPath: string
  owner: string
  httpsUrl: string
  sshUrl: string
}

export interface RequestHead extends OpenRequest {
  headSha: string
  // Null when the fork was deleted. GitLab leaves it out for a request from the same project.
  headRepository: HeadRepository | null
}

export type RequestLifecycle = 'open' | 'merged' | 'closed'

// The open requests of the signed-in user: assigned to them, waiting for their review, or theirs.
export type RequestList = 'assigned' | 'reviewing' | 'authored'

export interface RequestOverview extends OpenRequest {
  state: RequestLifecycle
  // Markdown.
  body: string
  createdAt: string
  labels: string[]
  assignees: string[]
  reviewers: string[]
}

// Left is the old side of the request's diff, right the new one.
export type DiffSide = 'left' | 'right'

// GitHub's reactions, in its order. GitLab's award emoji of the same meaning count as them.
export const REACTIONS = [
  'thumbsUp',
  'thumbsDown',
  'laugh',
  'hooray',
  'confused',
  'heart',
  'rocket',
  'eyes',
] as const

export type ReactionKind = (typeof REACTIONS)[number]

export interface Reaction {
  kind: ReactionKind
  count: number
  // The signed-in user gave it.
  isMine: boolean
}

export interface ReviewComment {
  id: string
  author: string | null
  body: string
  createdAt: string
  url: string | null
  // Part of the signed-in user's pending review: only they see it until it is submitted.
  isDraft: boolean
  // Only the kinds someone gave. Absent when the forge did not say.
  reactions?: Reaction[]
}

// A line of the request's diff. A line is on the old side, the new side or both.
export interface DiffPoint {
  oldLine: number | null
  newLine: number | null
  // Where the line falls in each file, counted on both sides. GitLab's line codes use it.
  oldIndex: number
  newIndex: number
}

export interface NewReviewThread {
  path: string
  oldPath: string
  side: DiffSide
  start: DiffPoint
  end: DiffPoint
  body: string
}

export type ReviewVerdict = 'comment' | 'approve' | 'requestChanges'

// Dismissed: marked viewed, then changed on the forge since.
export type FileViewState = 'viewed' | 'unviewed' | 'dismissed'

// The signed-in user's pending review of one request. Comments stay drafts until submitted.
export interface PendingReviewApi {
  readonly verdicts: readonly ReviewVerdict[]
  addThread(thread: NewReviewThread): Promise<void>
  reply(threadId: string, body: string): Promise<void>
  editDraft(commentId: string, body: string): Promise<void>
  deleteDraft(commentId: string): Promise<void>
  submit(verdict: ReviewVerdict, body: string): Promise<void>
  discard(): Promise<void>
  setResolved(threadId: string, isResolved: boolean): Promise<void>
  // On a submitted comment: reactions are not part of the review.
  setReaction(commentId: string, kind: ReactionKind, isOn: boolean): Promise<void>
}

export interface ReviewThreads {
  // The head the forge places the threads against.
  headSha: string | null
  threads: ReviewThread[]
  // More threads or comments than Ukemi reads.
  isTruncated: boolean
}

export interface ReviewThread {
  id: string
  path: string
  // The file's path before a rename, when the forge says.
  oldPath: string | null
  side: DiffSide
  // 1-based lines of the side's file. Null for a comment on the whole file.
  startLine: number | null
  line: number | null
  isResolved: boolean
  // Written on an earlier head; the lines are those of that head.
  isOutdated: boolean
  comments: ReviewComment[]
}

export interface ForgeClient {
  readonly kind: ForgeKind
  readonly host: string
  listRequests(branches: readonly string[], limit?: number): Promise<RequestBadge[]>
  createRequest(input: CreateRequestInput): Promise<RequestBadge>
  mergeRequest(number: number, method: MergeMethod): Promise<MergeOutcome>
  updateRequestBase(number: number, base: string): Promise<void>
  syncNativeStack?(numbers: readonly number[]): Promise<NativeStackResult>
  // The CI of a pushed commit. Null when the forge does not know the commit.
  commitCi?(commitId: string): Promise<CommitCi | null>
  // Every author's open requests, newest first.
  listOpenRequests?(limit: number): Promise<OpenRequest[]>
  listMyRequests?(list: RequestList, limit: number): Promise<OpenRequest[]>
  requestOverview?(number: number): Promise<RequestOverview>
  requestHead?(number: number): Promise<RequestHead>
  // Requests the forge does not know are left out.
  requestStates?(numbers: readonly number[]): Promise<Map<number, RequestLifecycle>>
  // The comment threads on the request's diff. General comments are left out.
  reviewThreads?(number: number): Promise<ReviewThreads>
  pendingReview?(number: number): PendingReviewApi
  // The signed-in user's viewed marks on the request's files, by path, when the forge keeps them.
  viewedFiles?(number: number): Promise<Map<string, FileViewState>>
  setFileViewed?(number: number, path: string, isViewed: boolean): Promise<void>
}

export type HttpFetch = (url: string, init: RequestInit) => Promise<Response>

export class ForgeError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly body?: unknown,
    // How long the forge asks to wait, when it sent a rate limit header.
    readonly retryAfterMs: number | null = null,
  ) {
    super(message)
    this.name = 'ForgeError'
  }

  // GitHub answers 403 for a used-up or secondary rate limit, GitLab 429.
  get isRateLimited(): boolean {
    return (
      this.status === 429 ||
      (this.status === 403 && (this.retryAfterMs !== null || /rate limit/i.test(this.message)))
    )
  }

  get isAuthError(): boolean {
    return (this.status === 401 || this.status === 403) && !this.isRateLimited
  }
}

// Reads `Retry-After`, or the reset time of a used-up limit: GitHub's `x-ratelimit-*` and GitLab's
// `ratelimit-*` headers.
export function retryAfterMs(headers: Headers, now = Date.now()): number | null {
  const retryAfter = headers.get('retry-after')
  if (retryAfter !== null) {
    const seconds = Number(retryAfter)
    if (Number.isFinite(seconds)) {
      return Math.max(0, seconds * 1000)
    }
    const date = Date.parse(retryAfter)
    return Number.isNaN(date) ? null : Math.max(0, date - now)
  }
  const remaining = headers.get('x-ratelimit-remaining') ?? headers.get('ratelimit-remaining')
  const reset = Number(headers.get('x-ratelimit-reset') ?? headers.get('ratelimit-reset'))
  if (remaining === '0' && reset > 0) {
    return Math.max(0, reset * 1000 - now)
  }
  return null
}

const REQUEST_TIMEOUT_MS = 30_000

const MAX_REDIRECTS = 3

// Custom auth headers such as PRIVATE-TOKEN survive cross-origin redirects, so redirects are
// followed by hand and only within the original origin.
async function fetchSameOrigin(
  fetchImpl: HttpFetch,
  url: string,
  init: RequestInit,
): Promise<Response> {
  const origin = new URL(url).origin
  let target = url
  let current = init
  for (let hops = 0; ; hops++) {
    const response = await fetchImpl(target, { ...current, redirect: 'manual' })
    const location = response.headers.get('location')
    if (response.status < 300 || response.status >= 400 || !location) {
      return response
    }
    const next = new URL(location, target)
    if (next.origin !== origin || hops >= MAX_REDIRECTS) {
      throw new ForgeError(`Refused to follow a redirect to ${next.origin}`, response.status)
    }
    target = next.toString()
    const keepsMethod = response.status === 307 || response.status === 308
    const method = (current.method ?? 'GET').toUpperCase()
    if (!keepsMethod && method !== 'GET' && method !== 'HEAD') {
      current = { ...current, method: 'GET', body: null }
    }
  }
}

export async function requestJson(
  fetchImpl: HttpFetch,
  url: string,
  init: RequestInit & { token: string; authScheme: 'Bearer' | 'PRIVATE-TOKEN' },
): Promise<unknown> {
  const { token, authScheme, ...rest } = init
  const auth: Record<string, string> =
    authScheme === 'Bearer' ? { Authorization: `Bearer ${token}` } : { 'PRIVATE-TOKEN': token }
  const response = await fetchSameOrigin(fetchImpl, url, {
    ...rest,
    headers: {
      Accept: 'application/json',
      'Content-Type': 'application/json',
      'User-Agent': 'ukemi-vscode',
      ...auth,
      ...(rest.headers as Record<string, string> | undefined),
    },
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  })
  const text = await response.text()
  const body: unknown = text ? safeJson(text) : null
  if (!response.ok) {
    throw new ForgeError(
      apiErrorMessage(body, response.status),
      response.status,
      body,
      retryAfterMs(response.headers),
    )
  }
  return body
}

function safeJson(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    return text
  }
}

function apiErrorMessage(body: unknown, status: number): string {
  if (body && typeof body === 'object') {
    const record = body as Record<string, unknown>
    const message = record.message ?? record.error ?? record.errors
    if (message !== undefined) {
      return `HTTP ${status}: ${typeof message === 'string' ? message : JSON.stringify(message)}`
    }
  }
  return `HTTP ${status}`
}
