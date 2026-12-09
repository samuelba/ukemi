import { describe, expect, test } from 'vitest'
import { GithubClient } from '../../src/forge/github'
import { GitlabClient } from '../../src/forge/gitlab'
import type { HttpFetch } from '../../src/forge/types'

interface Call {
  url: string
  body: unknown
}

function recordingFetch(
  respond: (url: string, body: unknown) => unknown,
  calls: Call[],
): HttpFetch {
  return async (url, init) => {
    const body = typeof init.body === 'string' ? JSON.parse(init.body) : null
    calls.push({ url, body })
    const answer = respond(url, body)
    return answer === undefined
      ? new Response(JSON.stringify({ message: '404 Not found' }), { status: 404 })
      : new Response(JSON.stringify(answer), { status: 200 })
  }
}

function githubPull(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    number: 12,
    title: 'Fix it',
    url: 'https://github.com/o/r/pull/12',
    isDraft: false,
    headRefName: 'fix',
    baseRefName: 'main',
    headRefOid: 'a'.repeat(40),
    isCrossRepository: true,
    author: { login: 'bob' },
    headRepository: {
      nameWithOwner: 'bob/r',
      url: 'https://github.com/bob/r',
      sshUrl: 'git@github.com:bob/r.git',
      owner: { login: 'bob' },
    },
    ...overrides,
  }
}

describe('GitHub checkout lookups', () => {
  test('lists every author open pull request', async () => {
    const calls: Call[] = []
    const client = new GithubClient(
      'github.com',
      'o/r',
      't',
      recordingFetch(
        () => ({ data: { repository: { pullRequests: { nodes: [githubPull()] } } } }),
        calls,
      ),
    )

    const requests = await client.listOpenRequests(500)

    expect(requests).toEqual([
      {
        number: 12,
        title: 'Fix it',
        url: 'https://github.com/o/r/pull/12',
        author: 'bob',
        isDraft: false,
        headBranch: 'fix',
        baseBranch: 'main',
        isFork: true,
      },
    ])
    expect(calls[0]?.body).toMatchObject({ variables: { owner: 'o', name: 'r', count: 100 } })
  })

  test('reads the head and the fork of a pull request', async () => {
    const client = new GithubClient(
      'github.com',
      'o/r',
      't',
      recordingFetch(() => ({ data: { repository: { pullRequest: githubPull() } } }), []),
    )

    const head = await client.requestHead(12)

    expect(head.headSha).toBe('a'.repeat(40))
    expect(head.headRepository).toEqual({
      projectPath: 'bob/r',
      owner: 'bob',
      httpsUrl: 'https://github.com/bob/r.git',
      sshUrl: 'git@github.com:bob/r.git',
    })
  })

  test('reports a deleted fork and a missing pull request', async () => {
    const deleted = new GithubClient(
      'github.com',
      'o/r',
      't',
      recordingFetch(
        () => ({ data: { repository: { pullRequest: githubPull({ headRepository: null }) } } }),
        [],
      ),
    )
    const missing = new GithubClient(
      'github.com',
      'o/r',
      't',
      recordingFetch(
        () => ({
          data: { repository: { pullRequest: null } },
          errors: [{ type: 'NOT_FOUND', message: 'Could not resolve to a PullRequest' }],
        }),
        [],
      ),
    )

    expect((await deleted.requestHead(12)).headRepository).toBeNull()
    await expect(missing.requestHead(99)).rejects.toMatchObject({ status: 404 })
  })

  test('reads the states of several pull requests in one query, without the missing ones', async () => {
    const calls: Call[] = []
    const client = new GithubClient(
      'github.com',
      'o/r',
      't',
      recordingFetch(
        () => ({
          data: {
            repository: {
              p0: { number: 1, state: 'MERGED' },
              p1: { number: 2, state: 'OPEN' },
              p2: null,
            },
          },
          errors: [
            {
              type: 'NOT_FOUND',
              message: 'Could not resolve to a PullRequest with the number of 3.',
              path: ['repository', 'p2'],
            },
          ],
        }),
        calls,
      ),
    )

    const states = await client.requestStates([1, 2, 3, 1])

    expect([...states]).toEqual([
      [1, 'merged'],
      [2, 'open'],
    ])
    expect(calls).toHaveLength(1)
    expect(await client.requestStates([])).toEqual(new Map())
  })
})

function gitlabMr(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    iid: 3,
    title: 'Fix it',
    web_url: 'https://gitlab.com/g/r/-/merge_requests/3',
    state: 'opened',
    draft: true,
    source_branch: 'fix',
    target_branch: 'main',
    source_project_id: 20,
    target_project_id: 10,
    sha: 'b'.repeat(40),
    author: { username: 'bob' },
    ...overrides,
  }
}

describe('GitLab checkout lookups', () => {
  test('lists open merge requests', async () => {
    const calls: Call[] = []
    const client = new GitlabClient(
      'gitlab.com',
      'g/r',
      't',
      recordingFetch(() => [gitlabMr()], calls),
    )

    const [request] = await client.listOpenRequests(20)

    expect(request).toMatchObject({ number: 3, isDraft: true, isFork: true, author: 'bob' })
    expect(calls[0]?.url).toContain('/projects/g%2Fr/merge_requests?state=opened')
    expect(calls[0]?.url).toContain('per_page=20')
  })

  test('reads the source project of a fork', async () => {
    const client = new GitlabClient(
      'gitlab.com',
      'g/r',
      't',
      recordingFetch(
        (url) =>
          url.includes('/projects/20')
            ? {
                path_with_namespace: 'bob/team/r',
                http_url_to_repo: 'https://gitlab.com/bob/team/r.git',
                ssh_url_to_repo: 'git@gitlab.com:bob/team/r.git',
              }
            : gitlabMr(),
        [],
      ),
    )

    const head = await client.requestHead(3)

    expect(head.headSha).toBe('b'.repeat(40))
    expect(head.headRepository).toEqual({
      projectPath: 'bob/team/r',
      owner: 'bob/team',
      httpsUrl: 'https://gitlab.com/bob/team/r.git',
      sshUrl: 'git@gitlab.com:bob/team/r.git',
    })
  })

  test('has no source project for a request from the same project or a deleted fork', async () => {
    const calls: Call[] = []
    const same = new GitlabClient(
      'gitlab.com',
      'g/r',
      't',
      recordingFetch(() => gitlabMr({ source_project_id: 10 }), calls),
    )
    const deleted = new GitlabClient(
      'gitlab.com',
      'g/r',
      't',
      recordingFetch((url) => (url.includes('/projects/20') ? undefined : gitlabMr()), []),
    )

    expect(await same.requestHead(3)).toMatchObject({ isFork: false, headRepository: null })
    expect(calls).toHaveLength(1)
    expect((await deleted.requestHead(3)).headRepository).toBeNull()
  })

  test('reads merge request states by iid', async () => {
    const calls: Call[] = []
    const client = new GitlabClient(
      'gitlab.com',
      'g/r',
      't',
      recordingFetch(
        () => [
          gitlabMr({ iid: 1, state: 'merged' }),
          gitlabMr({ iid: 2, state: 'closed' }),
          gitlabMr({ iid: 3, state: 'locked' }),
        ],
        calls,
      ),
    )

    const states = await client.requestStates([1, 2, 3])

    expect([...states]).toEqual([
      [1, 'merged'],
      [2, 'closed'],
      [3, 'open'],
    ])
    expect(calls[0]?.url).toContain('iids[]=1&iids[]=2&iids[]=3')
  })
})
