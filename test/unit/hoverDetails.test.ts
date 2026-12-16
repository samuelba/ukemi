import { describe, expect, test } from 'vitest'
import type { CommitView } from '../../shared/protocol'
import { hoverDetails } from '../../webview/src/graph/hoverDetails'

const person = { name: 'Ada', email: 'ada@example.com', timestamp: '2026-12-15T14:02:00Z' }

function commit(overrides: Partial<CommitView> = {}): CommitView {
  return {
    changeId: 'zzmvqkwt',
    changePrefix: 'zz',
    commitId: '1c37e167',
    commitPrefix: '1c',
    parents: [],
    description: '',
    author: person,
    committer: person,
    localBookmarks: [],
    remoteBookmarks: [],
    tags: [],
    workingCopies: [],
    changeOffset: null,
    isWorkingCopy: false,
    isEmpty: false,
    hasConflict: false,
    isImmutable: false,
    isDivergent: false,
    isHidden: false,
    isMine: true,
    row: { id: '1c37e167', column: 0, width: 1, incoming: [], outgoing: [], passThrough: [] },
    edges: [],
    isTrunk: false,
    isBehindTrunk: false,
    requests: [],
    ...overrides,
  }
}

const options = { showGitTags: true }

describe('hoverDetails', () => {
  test('splits the description into its subject and body', () => {
    const details = hoverDetails(
      commit({ description: 'fix: stop\n\nFirst line.\n\nCloses #1\n' }),
      options,
    )
    expect(details.subject).toBe('fix: stop')
    expect(details.body).toBe('First line.\n\nCloses #1')
  })

  test('has no subject or body without a description', () => {
    expect(hoverDetails(commit(), options)).toMatchObject({ subject: '', body: '' })
  })

  test('names the states, but leaves whose change it is to the author line', () => {
    const details = hoverDetails(commit({ isImmutable: true, isMine: false }), options)
    expect(details.states).toEqual(['immutable'])
  })

  test('lists every ref, and tags only when they are shown', () => {
    const tagged = commit({
      localBookmarks: Array.from({ length: 9 }, (_, i) => ({
        name: `b${i}`,
        synced: true,
        conflict: false,
      })),
      tags: ['v1'],
    })
    expect(hoverDetails(tagged, options).refs).toHaveLength(10)
    expect(hoverDetails(tagged, { showGitTags: false }).refs).toHaveLength(9)
  })
})
