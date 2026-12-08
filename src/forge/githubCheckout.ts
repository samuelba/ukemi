import { z } from 'zod'
import {
  ForgeError,
  type OpenRequest,
  type RequestHead,
  type RequestLifecycle,
  type RequestList,
  type RequestOverview,
} from './types'

export const MAX_OPEN_REQUESTS = 100

const CHECKOUT_FIELDS = `fragment CheckoutFields on PullRequest {
  number title url isDraft headRefName baseRefName headRefOid isCrossRepository
  author { login }
  headRepository { nameWithOwner url sshUrl owner { login } }
}`

export const OPEN_PULLS_QUERY = `query($owner: String!, $name: String!, $count: Int!) {
  repository(owner: $owner, name: $name) {
    pullRequests(states: OPEN, first: $count, orderBy: {field: UPDATED_AT, direction: DESC}) {
      nodes { ...CheckoutFields }
    }
  }
}
${CHECKOUT_FIELDS}`

export const PULL_HEAD_QUERY = `query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) { ...CheckoutFields }
  }
}
${CHECKOUT_FIELDS}`

export function pullStatesQuery(numbers: readonly number[]): string {
  const lookups = numbers
    .map((number, index) => `    p${index}: pullRequest(number: ${number}) { number state }`)
    .join('\n')
  return `query($owner: String!, $name: String!) {
  repository(owner: $owner, name: $name) {
${lookups}
  }
}`
}

const checkoutPullSchema = z.object({
  number: z.number(),
  title: z.string(),
  url: z.string(),
  isDraft: z.boolean(),
  headRefName: z.string(),
  baseRefName: z.string(),
  headRefOid: z.string(),
  isCrossRepository: z.boolean(),
  author: z.object({ login: z.string() }).nullable(),
  headRepository: z
    .object({
      nameWithOwner: z.string(),
      url: z.string(),
      sshUrl: z.string(),
      owner: z.object({ login: z.string() }),
    })
    .nullable(),
})

type CheckoutPull = z.infer<typeof checkoutPullSchema>

const openPullsSchema = z.object({
  data: z.object({
    repository: z.object({ pullRequests: z.object({ nodes: z.array(checkoutPullSchema) }) }),
  }),
})

const pullHeadSchema = z.object({
  data: z.object({ repository: z.object({ pullRequest: checkoutPullSchema.nullable() }) }),
})

const pullStatesSchema = z.object({
  data: z.object({
    repository: z.record(
      z.object({ number: z.number(), state: z.enum(['OPEN', 'CLOSED', 'MERGED']) }).nullable(),
    ),
  }),
})

function openRequest(pull: CheckoutPull): OpenRequest {
  return {
    number: pull.number,
    title: pull.title,
    url: pull.url,
    author: pull.author?.login ?? null,
    isDraft: pull.isDraft,
    headBranch: pull.headRefName,
    baseBranch: pull.baseRefName,
    isFork: pull.isCrossRepository,
  }
}

export function parseOpenPulls(body: unknown): OpenRequest[] {
  return openPullsSchema.parse(body).data.repository.pullRequests.nodes.map(openRequest)
}

export function parsePullHead(body: unknown, number: number): RequestHead {
  const pull = pullHeadSchema.parse(body).data.repository.pullRequest
  if (!pull) {
    throw new ForgeError(`GitHub has no pull request #${number}`, 404)
  }
  const repo = pull.headRepository
  return {
    ...openRequest(pull),
    headSha: pull.headRefOid,
    headRepository: repo
      ? {
          projectPath: repo.nameWithOwner,
          owner: repo.owner.login,
          httpsUrl: `${repo.url}.git`,
          sshUrl: repo.sshUrl,
        }
      : null,
  }
}

const LIFECYCLE: Readonly<Record<'OPEN' | 'CLOSED' | 'MERGED', RequestLifecycle>> = {
  OPEN: 'open',
  CLOSED: 'closed',
  MERGED: 'merged',
}

export function parsePullStates(body: unknown): Map<number, RequestLifecycle> {
  const states = new Map<number, RequestLifecycle>()
  for (const pull of Object.values(pullStatesSchema.parse(body).data.repository)) {
    if (pull) {
      states.set(pull.number, LIFECYCLE[pull.state])
    }
  }
  return states
}

const SEARCH_QUALIFIER: Readonly<Record<RequestList, string>> = {
  assigned: 'assignee:@me',
  reviewing: 'review-requested:@me',
  authored: 'author:@me',
}

export const MY_PULLS_QUERY = `query($query: String!, $count: Int!) {
  search(query: $query, type: ISSUE, first: $count) {
    nodes { ... on PullRequest { ...CheckoutFields } }
  }
}
${CHECKOUT_FIELDS}`

export function myPullsSearch(repository: string, list: RequestList): string {
  return `repo:${repository} is:pr is:open sort:updated-desc ${SEARCH_QUALIFIER[list]}`
}

const myPullsSchema = z.object({
  data: z.object({ search: z.object({ nodes: z.array(checkoutPullSchema) }) }),
})

export function parseMyPulls(body: unknown): OpenRequest[] {
  return myPullsSchema.parse(body).data.search.nodes.map(openRequest)
}

export const PULL_OVERVIEW_QUERY = `query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      ...CheckoutFields
      body state createdAt
      labels(first: 50) { nodes { name } }
      assignees(first: 50) { nodes { login } }
      reviewRequests(first: 50) {
        nodes { requestedReviewer { ... on User { login } ... on Team { name } } }
      }
      latestReviews(first: 50) { nodes { author { login } } }
    }
  }
}
${CHECKOUT_FIELDS}`

const nodesOf = <T extends z.ZodTypeAny>(item: T) => z.object({ nodes: z.array(item) })

const pullOverviewSchema = z.object({
  data: z.object({
    repository: z.object({
      pullRequest: checkoutPullSchema
        .extend({
          body: z.string(),
          state: z.enum(['OPEN', 'CLOSED', 'MERGED']),
          createdAt: z.string(),
          labels: nodesOf(z.object({ name: z.string() })),
          assignees: nodesOf(z.object({ login: z.string() })),
          reviewRequests: nodesOf(
            z.object({
              requestedReviewer: z
                .object({ login: z.string().optional(), name: z.string().optional() })
                .nullable(),
            }),
          ),
          latestReviews: nodesOf(z.object({ author: z.object({ login: z.string() }).nullable() })),
        })
        .nullable(),
    }),
  }),
})

export function parsePullOverview(body: unknown, number: number): RequestOverview {
  const pull = pullOverviewSchema.parse(body).data.repository.pullRequest
  if (!pull) {
    throw new ForgeError(`GitHub has no pull request #${number}`, 404)
  }
  const requested = pull.reviewRequests.nodes.flatMap(({ requestedReviewer: reviewer }) => {
    const name = reviewer?.login ?? reviewer?.name
    return name ? [name] : []
  })
  const reviewed = pull.latestReviews.nodes.flatMap((review) =>
    review.author ? [review.author.login] : [],
  )
  return {
    ...openRequest(pull),
    state: LIFECYCLE[pull.state],
    body: pull.body,
    createdAt: pull.createdAt,
    labels: pull.labels.nodes.map((label) => label.name),
    assignees: pull.assignees.nodes.map((user) => user.login),
    reviewers: [...new Set([...requested, ...reviewed])],
  }
}
