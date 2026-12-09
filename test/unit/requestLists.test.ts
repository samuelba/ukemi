import { describe, expect, test } from 'vitest'
import { absoluteUploads, overviewMarkdown } from '../../src/app/review/requestOverview'
import { GithubClient } from '../../src/forge/github'
import { GitlabClient } from '../../src/forge/gitlab'
import type { HttpFetch, RequestOverview } from '../../src/forge/types'

const PULL = {
  number: 7,
  title: 'Fix it',
  url: 'https://github.com/o/r/pull/7',
  isDraft: false,
  headRefName: 'fix',
  baseRefName: 'main',
  headRefOid: 'abc',
  isCrossRepository: false,
  author: { login: 'ann' },
  headRepository: null,
}

function github(respond: (body: { query: string; variables: Record<string, unknown> }) => unknown) {
  const calls: Array<{ query: string; variables: Record<string, unknown> }> = []
  const fetch: HttpFetch = async (_url, init) => {
    const body = JSON.parse(String(init.body)) as {
      query: string
      variables: Record<string, unknown>
    }
    calls.push(body)
    return new Response(JSON.stringify(respond(body)))
  }
  return { client: new GithubClient('github.com', 'o/r', 't', fetch), calls }
}

describe('GitHub request lists', () => {
  test('searches the open pull requests of the repository waiting for my review', async () => {
    const { client, calls } = github(() => ({ data: { search: { nodes: [PULL] } } }))

    const requests = await client.listMyRequests('reviewing', 20)

    expect(requests.map((request) => [request.number, request.author])).toEqual([[7, 'ann']])
    expect(calls[0]?.variables).toEqual({
      query: 'repo:o/r is:pr is:open sort:updated-desc review-requested:@me',
      count: 20,
    })
  })

  test('reads the overview with the requested and the past reviewers', async () => {
    const { client } = github(() => ({
      data: {
        repository: {
          pullRequest: {
            ...PULL,
            body: 'Why and how',
            state: 'OPEN',
            createdAt: '2026-12-01T10:00:00Z',
            labels: { nodes: [{ name: 'bug' }] },
            assignees: { nodes: [{ login: 'ann' }] },
            reviewRequests: {
              nodes: [
                { requestedReviewer: { login: 'bob' } },
                { requestedReviewer: { name: 'core' } },
                { requestedReviewer: null },
              ],
            },
            latestReviews: { nodes: [{ author: { login: 'bob' } }, { author: { login: 'cy' } }] },
          },
        },
      },
    }))

    expect(await client.requestOverview(7)).toMatchObject({
      number: 7,
      state: 'open',
      body: 'Why and how',
      labels: ['bug'],
      assignees: ['ann'],
      reviewers: ['bob', 'core', 'cy'],
    })
  })

  test('reports a missing pull request', async () => {
    const { client } = github(() => ({ data: { repository: { pullRequest: null } } }))

    await expect(client.requestOverview(9)).rejects.toThrow(/no pull request #9/)
  })
})

const MR = {
  iid: 3,
  title: 'Fix',
  web_url: 'https://gitlab.com/g/r/-/merge_requests/3',
  state: 'opened',
  source_branch: 'fix',
  target_branch: 'main',
  source_project_id: 1,
  target_project_id: 1,
  author: { username: 'ann' },
}

function gitlab(respond: (url: string) => unknown) {
  const urls: string[] = []
  const fetch: HttpFetch = async (url) => {
    urls.push(url)
    return new Response(JSON.stringify(respond(url)))
  }
  return { client: new GitlabClient('gitlab.com', 'g/r', 't', fetch), urls }
}

describe('GitLab request lists', () => {
  test('lists the open merge requests with me as reviewer, assignee or author', async () => {
    const { client, urls } = gitlab((url) => (url.endsWith('/user') ? { id: 42 } : [MR]))

    expect((await client.listMyRequests('reviewing', 10)).map((mr) => mr.number)).toEqual([3])
    await client.listMyRequests('assigned', 10)
    await client.listMyRequests('authored', 10)

    expect(urls.filter((url) => url.includes('merge_requests?'))).toEqual(
      ['reviewer_id', 'assignee_id', 'author_id'].map(
        (filter) =>
          `https://gitlab.com/api/v4/projects/g%2Fr/merge_requests?state=opened&${filter}=42&order_by=updated_at&sort=desc&per_page=10`,
      ),
    )
  })

  test('reads the overview of a merge request', async () => {
    const { client } = gitlab(() => ({
      ...MR,
      description: null,
      created_at: '2026-12-01T10:00:00Z',
      labels: ['infra'],
      assignees: [{ username: 'ann' }],
      reviewers: [{ username: 'bob' }],
    }))

    expect(await client.requestOverview(3)).toMatchObject({
      number: 3,
      state: 'open',
      body: '',
      labels: ['infra'],
      assignees: ['ann'],
      reviewers: ['bob'],
    })
  })
})

describe('overviewMarkdown', () => {
  const overview: RequestOverview = {
    number: 3,
    title: 'Fix',
    author: 'ann',
    isDraft: true,
    headBranch: 'fix',
    baseBranch: 'main',
    isFork: false,
    url: 'https://gitlab.com/g/r/-/merge_requests/3',
    state: 'open',
    body: 'See ![shot](/uploads/abc/shot.png) and <img src="/uploads/x.png">',
    createdAt: '2026-12-01T10:00:00Z',
    labels: ['infra'],
    assignees: [],
    reviewers: ['bob'],
  }

  test('shows the state, the people and the description with its uploads linked', () => {
    const text = overviewMarkdown(overview, 'gitlab')

    expect(text).toContain('# Fix (#3)')
    expect(text).toContain('**Open** · Draft · by @ann · opened 2026-12-01')
    expect(text).toContain('| Assignees | none |')
    expect(text).toContain('| Reviewers | @bob |')
    expect(text).toContain('[Open on GitLab](https://gitlab.com/g/r/-/merge_requests/3)')
    expect(text).toContain('![shot](https://gitlab.com/g/r/uploads/abc/shot.png)')
    expect(text).toContain('<img src="https://gitlab.com/g/r/uploads/x.png">')
  })

  test('leaves GitHub links alone, breaks GitHub lines and says when there is no description', () => {
    const github = { ...overview, url: 'https://github.com/o/r/pull/3', body: ' ' }

    expect(overviewMarkdown(github, 'github')).toContain('_No description._')
    expect(overviewMarkdown({ ...github, body: 'a\nb' }, 'github')).toContain('a  \nb')
    expect(overviewMarkdown({ ...overview, body: 'a\nb' }, 'gitlab')).toContain('a\nb')
    expect(absoluteUploads('![a](/uploads/a.png)', github.url, 'github')).toBe(
      '![a](/uploads/a.png)',
    )
  })
})
