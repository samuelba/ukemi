import { z } from 'zod'
import { definedSpan, pipelineFields, pipelineSpan, type TimeSpan } from '../../shared/ciTiming'
import type { CiCheck, CiState, CommitCi, RequestBadge, RequestState } from '../../shared/protocol'
import { isSafeHttpsHost } from './hostName'
import { mapLimited } from '../util/mapLimited'
import {
  clampPageSize,
  clampRequestLimit,
  DEFAULT_REQUEST_LIMIT,
  MAX_PAGE_SIZE,
  GITLAB_CONCURRENCY,
  REQUESTS_PER_BRANCH,
} from './requestLimit'
import {
  ForgeError,
  requestJson,
  type CreateRequestInput,
  type ForgeClient,
  type HttpFetch,
  type MergeMethod,
  type MergeOutcome,
  type OpenRequest,
  type RequestHead,
  type RequestLifecycle,
  type RequestList,
  type RequestOverview,
  type PendingReviewApi,
  type ReviewThread,
  type ReviewThreads,
} from './types'
import {
  AWARDS_PER_PAGE,
  awardsSchema,
  DISCUSSIONS_PER_PAGE,
  discussionsSchema,
  draftNotesSchema,
  GitlabPendingReview,
  type GitlabAwards,
  reactionsOfAwards,
  readPages,
  reviewThreadsOf,
  withDrafts,
} from './gitlabReview'
import {
  checkoutMergeRequestSchema,
  headRepository,
  mergeRequestHead,
  mergeRequestLifecycle,
  mergeRequestOverview,
  mergeRequestOverviewSchema,
  myMergeRequestsQuery,
  openMergeRequest,
  sourceProjectSchema,
} from './gitlabCheckout'

// Job lists cost several calls each, so only this many of the user's open requests load them.
const JOB_DETAIL_LIMIT = 10
const JOB_LIMIT = 100
const MAX_JOB_PAGES = 3
const MISSING_BRANCH_RETRIES = 10
const MISSING_BRANCH_MAX_DELAY_MS = 3200
const MISSING_BRANCH_DELAYS_MS = [400, 800, 1600, MISSING_BRANCH_MAX_DELAY_MS]

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms)
  })
}

function missingBranchDelay(retry: number): number {
  const last = MISSING_BRANCH_DELAYS_MS.length - 1
  return MISSING_BRANCH_DELAYS_MS[Math.min(retry, last)] ?? MISSING_BRANCH_MAX_DELAY_MS
}

function field(value: unknown, key: string): unknown {
  if (!value || typeof value !== 'object') {
    return undefined
  }
  return (value as Record<string, unknown>)[key]
}

function isMissingSourceBranch(error: unknown): boolean {
  if (!(error instanceof ForgeError) || error.status !== 400) {
    return false
  }
  const source = field(field(error.body, 'message'), 'source_branch')
  return Array.isArray(source) && source.includes('does not exist')
}

// A used-up rate limit still fails the refresh, so that the refreshes pause.
function nullUnlessRateLimited(error: unknown): null {
  if (error instanceof ForgeError && error.isRateLimited) {
    throw error
  }
  return null
}

function byCreated<T extends { id?: number }>(items: readonly T[]): T[] {
  return [...items].sort((left, right) => (left.id ?? 0) - (right.id ?? 0))
}

function toCheck(job: GitlabJob): CiCheck {
  return {
    name: job.name,
    ...(job.stage ? { stage: job.stage } : {}),
    state: gitlabCi(job.status),
    url: job.web_url,
    ...definedSpan(job.started_at, job.finished_at),
  }
}

const pipelineSchema = z.object({
  id: z.number().optional(),
  status: z.string(),
  web_url: z.string().optional(),
  started_at: z.string().nullish(),
  finished_at: z.string().nullish(),
})

// The pipeline's own times when GitLab has them, else the span of its loaded jobs.
function pipelineTiming(pipeline: GitlabPipeline | null, checks: readonly CiCheck[]): TimeSpan {
  return pipeline?.started_at
    ? definedSpan(pipeline.started_at, pipeline.finished_at)
    : pipelineSpan(checks)
}

const mergeRequestSchema = z.object({
  iid: z.number(),
  title: z.string(),
  web_url: z.string(),
  state: z.string(),
  draft: z.boolean().optional(),
  work_in_progress: z.boolean().optional(),
  source_branch: z.string(),
  target_branch: z.string(),
  source_project_id: z.number().optional(),
  target_project_id: z.number().optional(),
  author: z.object({ id: z.number() }).optional(),
  head_pipeline: pipelineSchema.nullable().optional(),
})

const commitSchema = z.object({
  last_pipeline: pipelineSchema.nullable().optional(),
})

const detailSchema = z.object({
  head_pipeline: pipelineSchema.nullable().optional(),
})

const approvalsSchema = z.object({
  approved: z.boolean().optional(),
  approved_by: z.array(z.unknown()).optional(),
})

const projectSchema = z.object({
  remove_source_branch_after_merge: z.boolean().nullish(),
})

const jobSchema = z.object({
  id: z.number().optional(),
  name: z.string(),
  stage: z.string().optional(),
  status: z.string(),
  web_url: z.string(),
  started_at: z.string().nullish(),
  finished_at: z.string().nullish(),
})

const bridgeSchema = jobSchema.extend({
  downstream_pipeline: z
    .object({
      id: z.number(),
      project_id: z.number().optional(),
    })
    .nullable()
    .optional(),
})

type GitlabJob = z.infer<typeof jobSchema>
type GitlabBridge = z.infer<typeof bridgeSchema>

type GitlabMergeRequest = z.infer<typeof mergeRequestSchema>
type GitlabPipeline = z.infer<typeof pipelineSchema>

export type GitlabTokenKind = 'oauth' | 'pat'

export function gitlabState(
  mr: Pick<GitlabMergeRequest, 'state' | 'draft' | 'work_in_progress'>,
  approvals: { approved: boolean; approvalCount: number } | null,
): RequestState {
  if (mr.state === 'merged') {
    return 'merged'
  }
  if (mr.state === 'closed' || mr.state === 'locked') {
    return 'closed'
  }
  if (mr.draft || mr.work_in_progress) {
    return 'draft'
  }
  if (approvals?.approved && approvals.approvalCount > 0) {
    return 'approved'
  }
  return approvals && approvals.approvalCount > 0 ? 'reviewed' : 'open'
}

export function gitlabCi(status: string | undefined): CiState {
  switch (status) {
    case 'success':
      return 'success'
    case 'failed':
    case 'canceled':
      return 'failure'
    case 'running':
    case 'pending':
    case 'created':
    case 'waiting_for_resource':
    case 'preparing':
    case 'scheduled':
      return 'pending'
    case 'manual':
      return 'manual'
    case 'skipped':
      return 'skipped'
    default:
      return 'none'
  }
}

function manualIsOptional(checks: readonly CiCheck[]): boolean {
  return (
    checks.some((check) => check.state === 'success') &&
    checks.every(
      (check) =>
        check.state === 'success' ||
        check.state === 'manual' ||
        check.state === 'skipped' ||
        check.state === 'none',
    )
  )
}

export function gitlabPipelineCi(status: string | undefined, checks: readonly CiCheck[]): CiState {
  const pipeline = gitlabCi(status)
  if (pipeline === 'manual' && manualIsOptional(checks)) {
    return 'success'
  }
  return pipeline
}

// A fork's branch only shares a name with a bookmark here, unless the signed-in user wrote the
// merge request.
function isOwnSource(
  mr: Pick<GitlabMergeRequest, 'source_project_id' | 'target_project_id' | 'author'>,
  userId: number | null,
): boolean {
  if (mr.source_project_id === undefined || mr.target_project_id === undefined) {
    return true
  }
  return (
    mr.source_project_id === mr.target_project_id || (userId !== null && mr.author?.id === userId)
  )
}

// Award emoji are read per note, so a note's are kept for a while across loads of the threads.
const AWARDS_KEPT_MS = 2 * 60_000

export class GitlabClient implements ForgeClient {
  readonly kind = 'gitlab' as const
  private readonly projectId: string
  private userId: Promise<number> | null = null
  private readonly awards = new Map<string, { at: number; awards: GitlabAwards }>()

  constructor(
    readonly host: string,
    projectPath: string,
    private readonly token: string,
    private readonly fetchImpl: HttpFetch = fetch,
    private readonly tokenKind: GitlabTokenKind = 'pat',
    private readonly sleep: (ms: number) => Promise<void> = delay,
  ) {
    this.projectId = encodeURIComponent(projectPath)
  }

  private projectUrl(path: string): string {
    return this.api(`/projects/${this.projectId}${path}`)
  }

  private api(path: string): string {
    if (!isSafeHttpsHost(this.host)) {
      throw new Error('Invalid GitLab host')
    }
    return `https://${this.host}/api/v4${path}`
  }

  private call(url: string, init: RequestInit = {}): Promise<unknown> {
    return requestJson(this.fetchImpl, url, {
      ...init,
      token: this.token,
      authScheme: this.tokenKind === 'oauth' ? 'Bearer' : 'PRIVATE-TOKEN',
    })
  }

  async listRequests(
    branches: readonly string[],
    limit = DEFAULT_REQUEST_LIMIT,
  ): Promise<RequestBadge[]> {
    const wanted = [...new Set(branches)].slice(0, clampRequestLimit(limit))
    if (wanted.length === 0) {
      return []
    }
    const [userId, listed] = await Promise.all([
      this.currentUserId(),
      this.listMergeRequests(wanted),
    ])
    const mrs = listed.filter((mr) => isOwnSource(mr, userId))
    const open = mrs.filter((mr) => mr.state === 'opened')
    const withJobs = new Set(
      open
        .filter((mr) => userId !== null && mr.author?.id === userId)
        .slice(0, JOB_DETAIL_LIMIT)
        .map((mr) => mr.iid),
    )
    return mapLimited(mrs, GITLAB_CONCURRENCY, (mr) =>
      this.toBadge(mr, userId, mr.state === 'opened', withJobs.has(mr.iid)),
    )
  }

  // One lookup per head branch, so a busy project cannot push a bookmark's request out of a list
  // of the newest ones.
  private async listMergeRequests(branches: readonly string[]): Promise<GitlabMergeRequest[]> {
    const lists = await mapLimited(branches, GITLAB_CONCURRENCY, async (branch) => {
      const body = await this.call(
        this.projectUrl(
          `/merge_requests?state=all&order_by=updated_at&source_branch=${encodeURIComponent(branch)}` +
            `&per_page=${REQUESTS_PER_BRANCH}`,
        ),
      )
      return z
        .array(mergeRequestSchema)
        .parse(body)
        .filter((mr) => mr.source_branch === branch)
    })
    const byIid = new Map<number, GitlabMergeRequest>()
    for (const mr of lists.flat()) {
      byIid.set(mr.iid, mr)
    }
    return [...byIid.values()]
  }

  // Asked once per client; a failed lookup is tried again next time.
  private currentUserId(): Promise<number> {
    this.userId ??= this.call(this.api('/user'))
      .then((body) => z.object({ id: z.number() }).parse(body).id)
      .catch((error: unknown) => {
        this.userId = null
        throw error
      })
    return this.userId
  }

  private async noteAwards(number: number, id: string): Promise<GitlabAwards | null> {
    const kept = this.awards.get(id)
    if (kept && Date.now() - kept.at < AWARDS_KEPT_MS) {
      return kept.awards
    }
    const url = this.projectUrl(
      `/merge_requests/${number}/notes/${encodeURIComponent(id)}/award_emoji?per_page=${AWARDS_PER_PAGE}`,
    )
    const awards = await this.call(url)
      .then((body) => awardsSchema.parse(body))
      .catch(() => null)
    if (awards) {
      this.awards.set(id, { at: Date.now(), awards })
    }
    return awards
  }

  private async toBadge(
    mr: GitlabMergeRequest,
    userId: number | null,
    withDetails: boolean,
    withJobs: boolean,
  ): Promise<RequestBadge> {
    // Without its details a request still shows, with the listed pipeline and no approvals.
    const extra = withDetails ? await this.details(mr.iid).catch(nullUnlessRateLimited) : null
    const listed = mr.head_pipeline ?? null
    const pipeline = listed?.id !== undefined ? listed : (extra?.pipeline ?? listed)
    const checks =
      withJobs && mr.state === 'opened' && pipeline?.id !== undefined
        ? await this.jobs(pipeline.id)
        : []
    return {
      number: mr.iid,
      title: mr.title,
      url: mr.web_url,
      state: gitlabState(mr, extra?.approvals ?? null),
      ci: gitlabPipelineCi(pipeline?.status, checks),
      isMine: userId !== null && mr.author?.id === userId,
      ...(pipeline?.web_url ? { pipelineUrl: pipeline.web_url } : {}),
      ...pipelineFields(pipelineTiming(pipeline, checks)),
      checks,
      headBranch: mr.source_branch,
      baseBranch: mr.target_branch,
    }
  }

  async commitCi(commitId: string): Promise<CommitCi | null> {
    let body: unknown
    try {
      body = await this.call(this.projectUrl(`/repository/commits/${encodeURIComponent(commitId)}`))
    } catch (error: unknown) {
      if (error instanceof ForgeError && error.status === 404) {
        return null
      }
      throw error
    }
    const pipeline = commitSchema.parse(body).last_pipeline ?? null
    if (!pipeline) {
      return { commitId, ci: 'none', checks: [] }
    }
    const checks = pipeline.id === undefined ? [] : await this.jobs(pipeline.id)
    return {
      commitId,
      ci: gitlabPipelineCi(pipeline.status, checks),
      ...(pipeline.web_url ? { pipelineUrl: pipeline.web_url } : {}),
      ...pipelineFields(pipelineTiming(pipeline, checks)),
      checks,
    }
  }

  private async details(iid: number): Promise<{
    pipeline: GitlabPipeline | null
    approvals: { approved: boolean; approvalCount: number } | null
  }> {
    const [detail, approval] = await Promise.all([
      this.call(this.projectUrl(`/merge_requests/${iid}`)).then((body) => detailSchema.parse(body)),
      this.call(this.projectUrl(`/merge_requests/${iid}/approvals`))
        .then((body) => approvalsSchema.parse(body))
        .catch(nullUnlessRateLimited),
    ])
    return {
      pipeline: detail.head_pipeline ?? null,
      approvals: approval
        ? { approved: approval.approved ?? false, approvalCount: approval.approved_by?.length ?? 0 }
        : null,
    }
  }

  private async jobs(pipelineId: number): Promise<CiCheck[]> {
    try {
      const [jobs, bridges] = await Promise.all([
        this.listJobs(pipelineId),
        this.listBridges(pipelineId),
      ])
      const checks = byCreated([...jobs, ...bridges]).map(toCheck)
      for (const bridge of byCreated(bridges)) {
        const downstream = bridge.downstream_pipeline
        if (!downstream) {
          continue
        }
        try {
          const [childJobs, childBridges] = await Promise.all([
            this.listJobs(downstream.id, downstream.project_id),
            this.listBridges(downstream.id, downstream.project_id),
          ])
          checks.push(...byCreated([...childJobs, ...childBridges]).map(toCheck))
        } catch {
          continue
        }
      }
      return checks
    } catch {
      return []
    }
  }

  private async listJobs(pipelineId: number, projectId?: number): Promise<GitlabJob[]> {
    const collected: GitlabJob[] = []
    for (let page = 1; page <= MAX_JOB_PAGES; page += 1) {
      const body = await this.call(
        this.inProject(
          projectId,
          `/pipelines/${pipelineId}/jobs?per_page=${JOB_LIMIT}&page=${page}`,
        ),
      )
      const batch = z.array(jobSchema).parse(body)
      collected.push(...batch)
      if (batch.length < JOB_LIMIT) {
        break
      }
    }
    return collected
  }

  private async listBridges(pipelineId: number, projectId?: number): Promise<GitlabBridge[]> {
    try {
      const body = await this.call(
        this.inProject(projectId, `/pipelines/${pipelineId}/bridges?per_page=${JOB_LIMIT}`),
      )
      return z.array(bridgeSchema).parse(body)
    } catch {
      return []
    }
  }

  private inProject(projectId: number | undefined, path: string): string {
    const project = projectId === undefined ? this.projectId : encodeURIComponent(String(projectId))
    return this.api(`/projects/${project}${path}`)
  }

  // The API leaves a new request's "Delete source branch" unset, while the web form takes it from
  // the project. Null when the project setting cannot be read.
  private async removesSourceBranch(): Promise<boolean | null> {
    try {
      const body = await this.call(this.projectUrl(''))
      return projectSchema.parse(body).remove_source_branch_after_merge ?? null
    } catch (error: unknown) {
      return nullUnlessRateLimited(error)
    }
  }

  async listOpenRequests(limit: number): Promise<OpenRequest[]> {
    const count = clampPageSize(limit)
    const body = await this.call(
      this.projectUrl(
        `/merge_requests?state=opened&order_by=updated_at&sort=desc&per_page=${count}`,
      ),
    )
    return z.array(checkoutMergeRequestSchema).parse(body).map(openMergeRequest)
  }

  async listMyRequests(list: RequestList, limit: number): Promise<OpenRequest[]> {
    const count = clampPageSize(limit)
    const userId = await this.currentUserId()
    const body = await this.call(this.projectUrl(myMergeRequestsQuery(list, userId, count)))
    return z.array(checkoutMergeRequestSchema).parse(body).map(openMergeRequest)
  }

  async requestOverview(number: number): Promise<RequestOverview> {
    const body = await this.call(this.projectUrl(`/merge_requests/${number}`))
    return mergeRequestOverview(mergeRequestOverviewSchema.parse(body))
  }

  async requestHead(number: number): Promise<RequestHead> {
    const mr = checkoutMergeRequestSchema.parse(
      await this.call(this.projectUrl(`/merge_requests/${number}`)),
    )
    const head = openMergeRequest(mr)
    if (!head.isFork || mr.source_project_id == null) {
      return mergeRequestHead(mr, null)
    }
    try {
      const project = sourceProjectSchema.parse(
        await this.call(this.api(`/projects/${mr.source_project_id}`)),
      )
      return mergeRequestHead(mr, headRepository(project))
    } catch (error: unknown) {
      if (error instanceof ForgeError && error.status === 404) {
        return mergeRequestHead(mr, null)
      }
      throw error
    }
  }

  async requestStates(numbers: readonly number[]): Promise<Map<number, RequestLifecycle>> {
    const wanted = [...new Set(numbers)].filter((number) => Number.isSafeInteger(number))
    const states = new Map<number, RequestLifecycle>()
    for (let start = 0; start < wanted.length; start += MAX_PAGE_SIZE) {
      const page = wanted.slice(start, start + MAX_PAGE_SIZE)
      const iids = page.map((number) => `iids[]=${number}`).join('&')
      const body = await this.call(
        this.projectUrl(`/merge_requests?${iids}&per_page=${MAX_PAGE_SIZE}`),
      )
      for (const mr of z.array(checkoutMergeRequestSchema).parse(body)) {
        states.set(mr.iid, mergeRequestLifecycle(mr.state))
      }
    }
    return states
  }

  async reviewThreads(number: number): Promise<ReviewThreads> {
    const mr = checkoutMergeRequestSchema.parse(
      await this.call(this.projectUrl(`/merge_requests/${number}`)),
    )
    const { items: discussions, isTruncated } = await readPages(async (page) =>
      discussionsSchema.parse(
        await this.call(
          this.projectUrl(
            `/merge_requests/${number}/discussions?per_page=${DISCUSSIONS_PER_PAGE}&page=${page}`,
          ),
        ),
      ),
    )
    const drafts = await this.draftNotes(number)
    const headSha = mr.sha ?? ''
    const threads = reviewThreadsOf(discussions, headSha, mr.web_url)
    return {
      headSha: mr.sha ?? null,
      threads: withDrafts(await this.withReactions(number, threads), drafts, headSha),
      isTruncated,
    }
  }

  // GitLab lists award emoji per note only. A note whose awards fail to load shows none.
  private async withReactions(
    number: number,
    threads: readonly ReviewThread[],
  ): Promise<ReviewThread[]> {
    const ids = threads.flatMap((thread) => thread.comments.map((comment) => comment.id))
    if (ids.length === 0) {
      return [...threads]
    }
    const userId = await this.currentUserId().catch(() => null)
    const loaded = await mapLimited(ids, GITLAB_CONCURRENCY, async (id) => {
      const awards = await this.noteAwards(number, id)
      return [id, awards ? reactionsOfAwards(awards, userId) : undefined] as const
    })
    const reactions = new Map(loaded)
    return threads.map((thread) => ({
      ...thread,
      comments: thread.comments.map((comment) => ({
        ...comment,
        reactions: reactions.get(comment.id),
      })),
    }))
  }

  // An instance without draft notes answers 404.
  private async draftNotes(number: number): Promise<z.infer<typeof draftNotesSchema>> {
    try {
      const { items } = await readPages(async (page) =>
        draftNotesSchema.parse(
          await this.call(
            this.projectUrl(
              `/merge_requests/${number}/draft_notes?per_page=${DISCUSSIONS_PER_PAGE}&page=${page}`,
            ),
          ),
        ),
      )
      return items
    } catch (error: unknown) {
      if (error instanceof ForgeError && error.status === 404) {
        return []
      }
      throw error
    }
  }

  pendingReview(number: number): PendingReviewApi {
    return new GitlabPendingReview(
      (path, init) => this.call(this.projectUrl(`/merge_requests/${number}${path}`), init),
      () => this.currentUserId(),
      (noteId) => this.awards.delete(noteId),
    )
  }

  async createRequest(input: CreateRequestInput): Promise<RequestBadge> {
    const removeSource = await this.removesSourceBranch()
    const init: RequestInit = {
      method: 'POST',
      body: JSON.stringify({
        source_branch: input.head,
        target_branch: input.base,
        title: input.isDraft ? `Draft: ${input.title}` : input.title,
        description: input.body,
        ...(removeSource === null ? {} : { remove_source_branch: removeSource }),
      }),
    }
    const url = this.projectUrl('/merge_requests')
    // GitLab can reject the branch for a few seconds after a successful push.
    for (let retry = 0; ; retry += 1) {
      try {
        const mr = mergeRequestSchema.parse(await this.call(url, init))
        return {
          number: mr.iid,
          title: mr.title,
          url: mr.web_url,
          state: gitlabState(mr, null),
          ci: 'none',
          isMine: true,
          checks: [],
          headBranch: mr.source_branch,
          baseBranch: mr.target_branch,
        }
      } catch (error) {
        if (retry >= MISSING_BRANCH_RETRIES || !isMissingSourceBranch(error)) {
          throw error
        }
        await this.sleep(missingBranchDelay(retry))
      }
    }
  }

  async mergeRequest(number: number, method: MergeMethod): Promise<MergeOutcome> {
    await this.call(this.projectUrl(`/merge_requests/${number}/merge`), {
      method: 'PUT',
      // The request's own "Delete source branch" setting decides.
      body: JSON.stringify({ squash: method === 'squash' }),
    })
    return 'merged'
  }

  async updateRequestBase(number: number, base: string): Promise<void> {
    await this.call(this.projectUrl(`/merge_requests/${number}`), {
      method: 'PUT',
      body: JSON.stringify({ target_branch: base }),
    })
  }
}
