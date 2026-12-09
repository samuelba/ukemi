import { describe, expect, test } from 'vitest'
import type { ChangedFile } from '../../shared/model'
import type { FileHunks } from '../../src/app/review/diffHunks'
import {
  forgeViewStates,
  localViewStates,
  MAX_STORED_REQUESTS,
  requestFileAt,
  unviewedFiles,
  viewedCount,
  ViewedStore,
} from '../../src/app/review/viewedFiles'
import { GithubClient } from '../../src/forge/github'
import type { HttpFetch } from '../../src/forge/types'

const files = ['a', 'b', 'c'].map((path) => ({ path, status: 'modified' }) as ChangedFile)

function hunks(fingerprints: Record<string, string>): Map<string, FileHunks> {
  return new Map(
    Object.entries(fingerprints).map(([path, fingerprint]) => [
      path,
      { oldPath: path, hunks: [], fingerprint },
    ]),
  )
}

describe('view states', () => {
  test('keeps a file viewed while its diff is the one marked, and tells when it changed', () => {
    const states = localViewStates(files, hunks({ a: '1', b: '2', c: '3' }), { a: '1', b: 'old' })

    expect([...states]).toEqual([
      ['a', 'viewed'],
      ['b', 'changed'],
      ['c', 'unviewed'],
    ])
    expect(viewedCount(states)).toBe(1)
    expect(unviewedFiles(files, states).map((file) => file.path)).toEqual(['b', 'c'])
  })

  test("reads the forge's marks, a dismissed one as changed", () => {
    const states = forgeViewStates(
      files,
      new Map([
        ['a', 'viewed'],
        ['b', 'dismissed'],
      ]),
    )

    expect([...states.values()]).toEqual(['viewed', 'changed', 'unviewed'])
  })

  test('finds the file at a path of either side, a renamed one by its old path too', () => {
    const renamed = { path: 'new.ts', sourcePath: 'old.ts', status: 'renamed' } as ChangedFile

    expect(requestFileAt([...files, renamed], 'b')?.path).toBe('b')
    expect(requestFileAt([...files, renamed], 'old.ts')?.path).toBe('new.ts')
    expect(requestFileAt([...files, renamed], 'other.ts')).toBeUndefined()
  })
})

function memory() {
  const values = new Map<string, unknown>()
  return {
    values,
    get: (key: string) => values.get(key),
    update: async (key: string, value: unknown) => {
      values.set(key, value)
    },
  }
}

describe('ViewedStore', () => {
  test('adds and takes away marks per request', async () => {
    const store = new ViewedStore(memory())

    await store.set('r1', { a: '1', b: '2' })
    await store.set('r1', { b: null })
    await store.set('r2', { c: '3' })

    expect(store.marks('r1')).toEqual({ a: '1' })
    expect(store.marks('r2')).toEqual({ c: '3' })
    expect(store.marks('r3')).toEqual({})
  })

  test('keeps the requests used last and ignores what it cannot read', async () => {
    const backing = memory()
    const store = new ViewedStore(backing)
    for (let index = 0; index <= MAX_STORED_REQUESTS; index++) {
      await store.set(`r${index}`, { a: String(index) })
    }

    expect(store.marks('r0')).toEqual({})
    expect(store.marks(`r${MAX_STORED_REQUESTS}`)).toEqual({ a: String(MAX_STORED_REQUESTS) })

    backing.values.set('ukemi.review.viewed', 'garbage')
    expect(store.marks('r1')).toEqual({})
  })
})

describe('GitHub viewed files', () => {
  function github(respond: (query: string, variables: Record<string, unknown>) => unknown) {
    const calls: Array<{ query: string; variables: Record<string, unknown> }> = []
    const fetch: HttpFetch = async (_url, init) => {
      const body = JSON.parse(String(init.body)) as {
        query: string
        variables: Record<string, unknown>
      }
      calls.push(body)
      return new Response(JSON.stringify(respond(body.query, body.variables)))
    }
    return { client: new GithubClient('github.com', 'o/r', 't', fetch), calls }
  }

  test('reads the marks page by page', async () => {
    const { client } = github((_query, variables) => ({
      data: {
        repository: {
          pullRequest: {
            files:
              variables.after === null
                ? {
                    pageInfo: { hasNextPage: true, endCursor: 'c1' },
                    nodes: [
                      { path: 'a', viewerViewedState: 'VIEWED' },
                      { path: 'b', viewerViewedState: 'DISMISSED' },
                    ],
                  }
                : {
                    pageInfo: { hasNextPage: false, endCursor: null },
                    nodes: [{ path: 'c', viewerViewedState: 'UNVIEWED' }],
                  },
          },
        },
      },
    }))

    expect([...(await client.viewedFiles(7))]).toEqual([
      ['a', 'viewed'],
      ['b', 'dismissed'],
      ['c', 'unviewed'],
    ])
  })

  test('marks and unmarks a file on the pull request', async () => {
    const { client, calls } = github((query) =>
      query.includes('mutation')
        ? { data: {} }
        : { data: { repository: { pullRequest: { id: 'PR1' } } } },
    )

    await client.setFileViewed(7, 'src/a.ts', true)
    await client.setFileViewed(7, 'src/a.ts', false)

    expect(
      calls
        .filter((call) => call.query.startsWith('mutation'))
        .map((call) => [/\{\s*(\w+)\(/.exec(call.query)?.[1], call.variables]),
    ).toEqual([
      ['markFileAsViewed', { pullRequestId: 'PR1', path: 'src/a.ts' }],
      ['unmarkFileAsViewed', { pullRequestId: 'PR1', path: 'src/a.ts' }],
    ])
  })

  test('reports a missing pull request', async () => {
    const { client } = github(() => ({ data: { repository: { pullRequest: null } } }))

    await expect(client.viewedFiles(9)).rejects.toThrow(/no pull request #9/)
    await expect(client.setFileViewed(9, 'a', true)).rejects.toThrow(/no pull request #9/)
  })
})

describe('ViewedStore writes', () => {
  test('keeps both marks when two are set at once', async () => {
    let saved: unknown
    // Like a store that shows a write only once it is saved.
    const store = {
      get: () => saved,
      update: async (_key: string, value: unknown) => {
        await new Promise((resolve) => setTimeout(resolve, 5))
        saved = value
      },
    }
    const viewed = new ViewedStore(store)

    await Promise.all([viewed.set('#1', { 'a.ts': 'x' }), viewed.set('#1', { 'b.ts': 'y' })])

    expect(viewed.marks('#1')).toEqual({ 'a.ts': 'x', 'b.ts': 'y' })
  })
})
