import { execFileSync } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, test } from 'vitest'
import type { CommandEnv } from '../../src/app/commands/context'
import { Operations } from '../../src/app/operations'
import {
  endReview,
  fetchReviewHead,
  returnToPrevious,
  soleRequestRemote,
} from '../../src/app/review/reviewFlow'
import { loadReview, requestCommits, type ReviewTarget } from '../../src/app/review/reviewSession'
import type { ForgeClient, ReviewThread } from '../../src/forge/types'
import { JjRepo } from '../../src/jj/repo'
import { RepoModel } from '../../src/repo/repoModel'
import {
  readRemoteHeads,
  readRequestRemotes,
  recordRemoteRequest,
} from '../../src/repo/requestRemotes'
import { NULL_LOGGER } from '../../src/util/logger'
import { jj, makeRunner, makeTempDir, type Fixture } from '../helpers/jjFixture'

let fixture: Fixture
let root: string
let seed: string
let upstream: string
let model: RepoModel
let baseSha: string
let headSha: string

function git(cwd: string, ...args: string[]): string {
  return execFileSync(
    'git',
    ['-c', 'user.email=test@ukemi.dev', '-c', 'user.name=Ukemi Test', ...args],
    { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
  )
}

function commit(file: string, message: string): string {
  execFileSync('sh', ['-c', `echo "${message}" >> ${file}`], { cwd: seed })
  git(seed, 'add', file)
  git(seed, 'commit', '-q', '-m', message)
  return git(seed, 'rev-parse', 'HEAD').trim()
}

function revision(revset: string, template = 'commit_id'): string {
  return jj(root, 'log', '--no-graph', '-r', revset, '-T', template).trim()
}

function target(overrides: Partial<ReviewTarget> = {}): ReviewTarget {
  return {
    number: 7,
    title: 'Feature',
    url: 'https://github.com/o/r/pull/7',
    headSha,
    headBranch: 'feat',
    baseBranch: 'main',
    headRemote: 'origin',
    baseRemote: 'origin',
    previous: null,
    reviewChangeId: null,
    ...overrides,
  }
}

function answeringEnv(answer: (text: string, action: string) => string | undefined): CommandEnv {
  return {
    operations: new Operations(NULL_LOGGER),
    ui: {
      ask: async (_level: string, text: string, _options: unknown, action: string) =>
        answer(text, action),
      warn: async () => undefined,
    },
  } as unknown as CommandEnv
}

const THREAD: ReviewThread = {
  id: 't1',
  path: 'g',
  oldPath: null,
  side: 'right',
  startLine: null,
  line: 1,
  isResolved: false,
  isOutdated: false,
  comments: [],
}

beforeEach(async () => {
  fixture = makeTempDir()
  upstream = join(fixture.dir, 'upstream.git')
  seed = join(fixture.dir, 'seed')
  git(fixture.dir, 'init', '-q', '--bare', upstream)
  mkdirSync(seed)
  git(seed, 'init', '-q', '-b', 'main')
  baseSha = commit('f', 'base')
  git(seed, 'checkout', '-q', '-b', 'feat')
  commit('f', 'feat one')
  headSha = commit('g', 'feat two')
  git(seed, 'checkout', '-q', 'main')
  commit('h', 'main later')
  git(seed, 'push', '-q', upstream, 'main', 'feat')
  root = join(fixture.dir, 'repo')
  jj(fixture.dir, 'git', 'clone', upstream, root)
  model = new RepoModel(
    new JjRepo(root, makeRunner(), { requestRemotes: () => readRemoteHeads(root) }),
    NULL_LOGGER,
  )
  await model.refresh()
})

afterEach(() => fixture.cleanup())

describe('loadReview', () => {
  test('diffs the request from where it left its base, with its threads', async () => {
    const client = {
      reviewThreads: async () => ({ headSha, threads: [THREAD], isTruncated: true }),
    } as unknown as ForgeClient

    const review = await loadReview(model.repo, client, target())

    expect(review.headCommitId).toBe(headSha)
    expect(review.forkPointId).toBe(baseSha)
    expect(review.files.map((file) => file.path).sort()).toEqual(['f', 'g'])
    expect(review.hunks.get('f')?.hunks).toEqual([
      [
        { oldLine: 1, newLine: 1, oldIndex: 1, newIndex: 1 },
        { oldLine: null, newLine: 2, oldIndex: 2, newIndex: 2 },
      ],
    ])
    expect(review.threads).toEqual([THREAD])
    expect(review.threadsError).toBeNull()
    expect(review.threadsTruncated).toBe(true)
    const commits = await requestCommits(model.repo, review)
    expect(commits.map((c) => c.description.trim())).toEqual(['feat two', 'feat one'])
  })

  test('keeps the diff when the threads cannot load', async () => {
    const client = {
      reviewThreads: async () => {
        throw new Error('rate limited')
      },
    } as unknown as ForgeClient

    const failed = await loadReview(model.repo, client, target())
    const offline = await loadReview(model.repo, null, target())

    expect(failed).toMatchObject({ threads: [], threadsError: 'rate limited' })
    expect(failed.files).toHaveLength(2)
    expect(offline).toMatchObject({ threads: [], threadsError: null })
  })

  test('reviews the checked-out head even when the branch moved, and marks threads of another head outdated', async () => {
    git(seed, 'checkout', '-q', 'feat')
    const newSha = commit('g', 'feat three')
    git(seed, 'push', '-q', upstream, 'feat')
    await model.repo.fetch({ remote: 'origin', branches: ['feat'] })
    const client = {
      reviewThreads: async () => ({ headSha: newSha, threads: [THREAD], isTruncated: false }),
    } as unknown as ForgeClient

    const review = await loadReview(model.repo, client, target())

    expect(review.headCommitId).toBe(headSha)
    expect(review.threads).toEqual([{ ...THREAD, isOutdated: true }])
  })

  test('fails when the head is not in the repository', async () => {
    await expect(
      loadReview(model.repo, null, target({ headSha: '0123456789abcdef0123456789abcdef01234567' })),
    ).rejects.toThrow(/request head is not in the repository/)
  })
})

describe('fetchReviewHead', () => {
  let newSha: string

  let reviewChangeId: string

  beforeEach(() => {
    jj(root, 'new', 'feat@origin')
    reviewChangeId = revision('@', 'change_id')
    git(seed, 'checkout', '-q', 'feat')
    newSha = commit('g', 'feat three')
    git(seed, 'push', '-q', upstream, 'feat')
  })

  test('moves an untouched review change onto the new head', async () => {
    const fetched = await fetchReviewHead(model, target({ reviewChangeId }))

    expect(revision('@-')).toBe(newSha)
    expect(fetched).toEqual({
      target: target({ headSha: newSha, reviewChangeId: revision('@', 'change_id') }),
      movedWorkingCopy: true,
    })
  })

  test('leaves an empty change that is not the review change', async () => {
    const fetched = await fetchReviewHead(model, target({ reviewChangeId: 'other' }))

    expect(fetched.movedWorkingCopy).toBe(false)
    expect(revision('@-')).toBe(headSha)
  })

  test('leaves a review change with edits on the old head', async () => {
    writeFileSync(join(root, 'notes'), 'mine\n')

    const fetched = await fetchReviewHead(model, target({ reviewChangeId }))

    expect(fetched.movedWorkingCopy).toBe(false)
    expect(fetched.target.headSha).toBe(newSha)
    expect(revision('@-')).toBe(headSha)
  })
})

describe('returnToPrevious', () => {
  test('edits the previous change again', async () => {
    jj(root, 'describe', '-m', 'my work')
    const changeId = revision('@', 'change_id')
    const parentId = revision('@-')
    jj(root, 'new', 'feat@origin')

    const returned = await returnToPrevious(model, {
      changeId,
      parentIds: [parentId],
    })

    expect(returned).toBe('returned')
    expect(revision('@', 'change_id')).toBe(changeId)
  })

  test('starts a new change on the parents of a dropped empty change', async () => {
    const changeId = revision('@', 'change_id')
    const parentId = revision('@-')
    jj(root, 'new', 'feat@origin')

    const returned = await returnToPrevious(model, {
      changeId,
      parentIds: [parentId],
    })

    expect(returned).toBe('returned')
    expect(revision('@-')).toBe(parentId)
    expect(revision('@', 'change_id')).not.toBe(changeId)
  })

  test('starts a new change on a previous change that turned immutable', async () => {
    const returned = await returnToPrevious(model, {
      changeId: revision('root()', 'change_id'),
      parentIds: [],
    })

    expect(returned).toBe('returned')
    expect(revision('@-', 'change_id')).toBe(revision('root()', 'change_id'))
  })

  test('starts nothing on a parent that was abandoned since', async () => {
    jj(root, 'new', '-m', 'parent')
    const parentId = revision('@')
    jj(root, 'new')
    const changeId = revision('@', 'change_id')
    jj(root, 'new', 'feat@origin')
    jj(root, 'abandon', parentId)

    const returned = await returnToPrevious(model, { changeId, parentIds: [parentId] })

    expect(returned).toBe('gone')
  })

  test('gives up when the parents are gone too', async () => {
    const returned = await returnToPrevious(model, {
      changeId: 'kkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkk',
      parentIds: ['0123456789abcdef0123456789abcdef01234567'],
    })

    expect(returned).toBe('gone')
  })
})

describe('end review', () => {
  let fork: { name: string; url: string }

  beforeEach(async () => {
    fork = { name: 'alice', url: join(fixture.dir, 'fork.git') }
    git(fixture.dir, 'init', '-q', '--bare', fork.url)
    git(seed, 'push', '-q', fork.url, 'feat')
    await model.repo.addRemote(fork.name, fork.url)
    await recordRemoteRequest(root, fork, { number: 7, headBranch: 'feat' })
    await model.repo.fetch({ remote: fork.name, branches: ['feat'] })
  })

  test('finds the fork remote added for this request alone', async () => {
    expect(await soleRequestRemote(root, target({ headRemote: 'alice' }))).toBe('alice')
    expect(await soleRequestRemote(root, target())).toBeNull()

    await recordRemoteRequest(root, fork, { number: 8, headBranch: 'other' })

    expect(await soleRequestRemote(root, target({ headRemote: 'alice' }))).toBeNull()
  })

  test('returns to the previous change and removes the fork remote', async () => {
    jj(root, 'describe', '-m', 'my work')
    const changeId = revision('@', 'change_id')
    const parentId = revision('@-')
    jj(root, 'new', 'feat@alice')
    const questions: string[] = []

    await endReview(
      answeringEnv((text, action) => {
        questions.push(text)
        return action
      }),
      model,
      target({
        headRemote: 'alice',
        previous: { changeId, parentIds: [parentId] },
      }),
    )

    expect(questions).toEqual([
      'Return to the change you were on before #7?',
      'Remove remote "alice"?',
    ])
    expect(revision('@', 'change_id')).toBe(changeId)
    expect(jj(root, 'git', 'remote', 'list')).not.toMatch(/^alice /m)
    expect(revision('present(feat@alice)')).toBe('')
    expect(await readRequestRemotes(root)).toEqual([])
  })

  test('changes nothing when the user declines', async () => {
    jj(root, 'new', 'feat@alice')
    const reviewChange = revision('@')

    await endReview(
      answeringEnv(() => undefined),
      model,
      target({
        headRemote: 'alice',
        previous: { changeId: 'kkkk', parentIds: [] },
      }),
    )

    expect(revision('@')).toBe(reviewChange)
    expect(jj(root, 'git', 'remote', 'list')).toMatch(/^alice /m)
    expect(await readRequestRemotes(root)).toHaveLength(1)
  })
})
