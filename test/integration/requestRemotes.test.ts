import { execFileSync } from 'node:child_process'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, test } from 'vitest'
import type { CleanupSelection } from '../../shared/cleanup'
import type { CommandEnv } from '../../src/app/commands/context'
import type { ReviewTarget } from '../../src/app/review/reviewSession'
import { requestCommands } from '../../src/app/commands/requestCommands'
import { Operations } from '../../src/app/operations'
import type { RequestHead } from '../../src/forge/types'
import { JjRepo } from '../../src/jj/repo'
import { RepoModel } from '../../src/repo/repoModel'
import { NULL_LOGGER } from '../../src/util/logger'
import { cleanupSteps } from '../../src/repo/cleanupItems'
import { applyCleanupSteps, loadCleanup } from '../../src/repo/loadCleanup'
import {
  readRemoteHeads,
  readRequestRemotes,
  recordRemoteRequest,
  requestRemotesPath,
} from '../../src/repo/requestRemotes'
import { jj, makeRunner, makeTempDir, type Fixture } from '../helpers/jjFixture'

let fixture: Fixture
let root: string
let forkUrl: string
let repo: JjRepo

function git(cwd: string, ...args: string[]): string {
  return execFileSync(
    'git',
    ['-c', 'user.email=test@ukemi.dev', '-c', 'user.name=Ukemi Test', ...args],
    { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
  )
}

function commit(seed: string, file: string, message: string): void {
  execFileSync('sh', ['-c', `echo "${message}" >> ${file}`], { cwd: seed })
  git(seed, 'add', file)
  git(seed, 'commit', '-q', '-m', message)
}

function descriptions(revset: string): string[] {
  return jj(root, 'log', '--no-graph', '-r', revset, '-T', 'description.first_line() ++ "\\n"')
    .split('\n')
    .filter((line) => line.length > 0)
}

function remoteBookmarks(): string[] {
  return jj(root, 'bookmark', 'list', '--all-remotes', '-T', 'name ++ "@" ++ remote ++ "\\n"')
    .split('\n')
    .filter((line) => line.length > 0 && !line.endsWith('@'))
}

function selection(requestRemotes: readonly string[]): CleanupSelection {
  return {
    bookmarks: [],
    abandonBookmarkCommits: [],
    deletedBookmarks: [],
    deleteRemote: [],
    workspaces: [],
    deleteWorkspaceFiles: [],
    divergent: [],
    undescribed: [],
    requestRemotes,
  }
}

beforeEach(() => {
  fixture = makeTempDir()
  const upstream = join(fixture.dir, 'upstream.git')
  const fork = join(fixture.dir, 'fork.git')
  const seed = join(fixture.dir, 'seed')
  git(fixture.dir, 'init', '-q', '--bare', upstream)
  git(fixture.dir, 'init', '-q', '--bare', fork)
  mkdirSync(seed)
  git(seed, 'init', '-q', '-b', 'main')
  commit(seed, 'f', 'base')
  git(seed, 'push', '-q', upstream, 'main')
  git(seed, 'checkout', '-q', '-b', 'feat')
  commit(seed, 'f', 'feat one')
  commit(seed, 'f', 'feat two')
  git(seed, 'push', '-q', fork, 'feat')
  git(seed, 'checkout', '-q', '-b', 'other')
  commit(seed, 'g', 'other branch')
  git(seed, 'push', '-q', fork, 'other')
  root = join(fixture.dir, 'repo')
  jj(fixture.dir, 'git', 'clone', upstream, root)
  forkUrl = fork
  repo = new JjRepo(root, makeRunner(), { requestRemotes: () => readRemoteHeads(root) })
})

afterEach(() => fixture.cleanup())

async function checkOutFork(): Promise<void> {
  await repo.addRemote('alice', forkUrl)
  await recordRemoteRequest(
    root,
    { name: 'alice', url: forkUrl },
    { number: 7, headBranch: 'feat' },
  )
  await repo.fetch({ remote: 'alice', branches: ['feat'] })
}

describe('check out request', () => {
  const FORK_URL = 'https://github.com/bob/r.git'
  let headSha: string
  let warnings: string[]
  let reviews: ReviewTarget[]
  let savedGitConfig: string | undefined

  beforeEach(() => {
    headSha = git(join(fixture.dir, 'seed'), 'rev-parse', 'feat').trim()
    warnings = []
    reviews = []
    // The fork's forge URL leads to the local bare repository.
    savedGitConfig = process.env.GIT_CONFIG_GLOBAL
    const gitConfig = join(fixture.dir, 'gitconfig')
    writeFileSync(gitConfig, `[url "${forkUrl}"]\n\tinsteadOf = ${FORK_URL}\n`)
    process.env.GIT_CONFIG_GLOBAL = gitConfig
  })

  afterEach(() => {
    if (savedGitConfig === undefined) {
      delete process.env.GIT_CONFIG_GLOBAL
    } else {
      process.env.GIT_CONFIG_GLOBAL = savedGitConfig
    }
  })

  async function runCheckout(head: Partial<RequestHead>, answer = 'Add Remote'): Promise<void> {
    const model = new RepoModel(repo, NULL_LOGGER)
    await model.refresh()
    const client = {
      kind: 'github',
      host: 'github.com',
      listOpenRequests: async () => [],
      requestHead: async (number: number): Promise<RequestHead> => ({
        number,
        title: 'Fix',
        url: `https://github.com/o/r/pull/${number}`,
        author: 'bob',
        isDraft: false,
        headBranch: 'feat',
        baseBranch: 'main',
        isFork: true,
        headSha,
        headRepository: {
          projectPath: 'bob/r',
          owner: 'bob',
          httpsUrl: FORK_URL,
          sshUrl: 'git@github.com:bob/r.git',
        },
        ...head,
      }),
    }
    const env = {
      registry: { activeModel: model },
      operations: new Operations(NULL_LOGGER),
      logger: NULL_LOGGER,
      forge: {
        target: async () => ({
          kind: 'github',
          host: 'github.com',
          projectPath: 'o/r',
          remote: 'origin',
        }),
        client: async () => client,
      },
      ui: {
        progress: async <T>(_title: string, task: () => Promise<T>) => task(),
        pickOrType: () => ({ choice: Promise.resolve('#7'), update: () => undefined }),
        ask: async () => answer,
        info: async () => undefined,
        warn: async (text: string) => {
          warnings.push(text)
          return undefined
        },
        error: async (text: string) => {
          warnings.push(text)
          return undefined
        },
      },
      workbench: {
        startReview: async (_model: RepoModel, target: ReviewTarget) => {
          reviews.push(target)
        },
      },
    } as unknown as CommandEnv
    await requestCommands(env)['ukemi.request.checkout']?.()
  }

  function parentOfWorkingCopy(): string {
    return jj(root, 'log', '--no-graph', '-r', '@-', '-T', 'commit_id').trim()
  }

  test('adds a remote for a fork, fetches only the request head and starts a change on it', async () => {
    await runCheckout({})

    expect(warnings).toEqual([])
    expect(jj(root, 'git', 'remote', 'list')).toMatch(/^bob /m)
    expect(parentOfWorkingCopy()).toBe(headSha)
    expect(remoteBookmarks()).not.toContain('other@bob')
    expect(await readRequestRemotes(root)).toEqual([
      { name: 'bob', url: FORK_URL, requests: [{ number: 7, headBranch: 'feat' }] },
    ])
  })

  test('starts a review of the checked-out head that remembers the previous change', async () => {
    jj(root, 'describe', '-m', 'my work')
    const changeId = jj(root, 'log', '--no-graph', '-r', '@', '-T', 'change_id').trim()

    await runCheckout({})

    expect(reviews).toEqual([
      {
        number: 7,
        title: 'Fix',
        url: 'https://github.com/o/r/pull/7',
        headSha,
        headBranch: 'feat',
        baseBranch: 'main',
        headRemote: 'bob',
        baseRemote: 'origin',
        previous: { changeId, parentIds: [expect.any(String)] },
        reviewChangeId: jj(root, 'log', '--no-graph', '-r', '@', '-T', 'change_id').trim(),
      },
    ])
  })

  test('adds nothing when the user declines the fork remote', async () => {
    await runCheckout({}, 'Cancel')

    expect(jj(root, 'git', 'remote', 'list')).not.toContain('bob')
    expect(await readRequestRemotes(root)).toEqual([])
  })

  test('checks out a request of the same repository from its remote', async () => {
    git(join(fixture.dir, 'seed'), 'push', '-q', join(fixture.dir, 'upstream.git'), 'feat')

    await runCheckout({ isFork: false, headRepository: null })

    expect(warnings).toEqual([])
    expect(parentOfWorkingCopy()).toBe(headSha)
    expect(jj(root, 'git', 'remote', 'list').trim().split('\n')).toHaveLength(1)
    expect(await readRequestRemotes(root)).toEqual([])
  })

  test('warns when the fetched head is not the one the forge reports', async () => {
    await runCheckout({ headSha: 'f'.repeat(40) })

    expect(warnings).toEqual([expect.stringMatching(/differs from the forge/)])
    expect(parentOfWorkingCopy()).toBe(headSha)
  })
})

describe('request remotes', () => {
  test('a plain fetch only brings in the request heads of a fork remote', async () => {
    await checkOutFork()

    await repo.fetch()

    expect(remoteBookmarks()).toContain('feat@alice')
    expect(remoteBookmarks()).not.toContain('other@alice')
    expect(remoteBookmarks()).toContain('main@origin')
  })

  test('clean up removes the remote, its commits and its record', async () => {
    await checkOutFork()
    const snapshot = await loadCleanup(repo, [], async () => new Map([[7, 'merged' as const]]))

    const [remote] = snapshot.requestRemotes
    expect(remote).toMatchObject({ name: 'alice', checked: true, isStale: false })
    expect(remote?.abandonCommitIds).toHaveLength(2)

    await applyCleanupSteps(repo, cleanupSteps(snapshot, selection(['alice'])))

    expect(jj(root, 'git', 'remote', 'list')).not.toContain('alice')
    expect(descriptions('all()')).not.toContain('feat one')
    expect(await readRequestRemotes(root)).toEqual([])
  })

  test('clean up keeps the request commits a change of the user builds on', async () => {
    await checkOutFork()
    jj(root, 'new', 'feat@alice', '-m', 'my fix')
    jj(root, 'new', 'main@origin')
    const snapshot = await loadCleanup(repo, [])

    expect(snapshot.requestRemotes[0]?.abandonCommitIds).toEqual([])
    expect(snapshot.requestRemotes[0]?.checked).toBe(false)

    await applyCleanupSteps(repo, cleanupSteps(snapshot, selection(['alice'])))

    expect(descriptions('all()')).toEqual(
      expect.arrayContaining(['my fix', 'feat two', 'feat one']),
    )
  })

  test('keeps commits a change started on after the panel loaded', async () => {
    await checkOutFork()
    const snapshot = await loadCleanup(repo, [])
    expect(snapshot.requestRemotes[0]?.abandonCommitIds).toHaveLength(2)

    jj(root, 'new', 'feat@alice', '-m', 'late fix')
    await applyCleanupSteps(repo, cleanupSteps(snapshot, selection(['alice'])))

    expect(descriptions('all()')).toEqual(
      expect.arrayContaining(['late fix', 'feat two', 'feat one']),
    )
  })

  test('a fork that cannot be fetched does not stop the other remotes', async () => {
    await repo.addRemote('gone', join(fixture.dir, 'missing.git'))
    await recordRemoteRequest(
      root,
      { name: 'gone', url: join(fixture.dir, 'missing.git') },
      { number: 9, headBranch: 'feat' },
    )
    git(join(fixture.dir, 'seed'), 'push', '-q', join(fixture.dir, 'upstream.git'), 'other')

    await expect(repo.fetch()).rejects.toThrow()

    expect(remoteBookmarks()).toContain('other@origin')
  })

  test('tells every remote that could not be fetched', async () => {
    for (const [name, number] of [
      ['gone', 9],
      ['lost', 10],
    ] as const) {
      const url = join(fixture.dir, `${name}.git`)
      await repo.addRemote(name, url)
      await recordRemoteRequest(root, { name, url }, { number, headBranch: 'feat' })
    }

    const failure = await repo.fetch().then(
      () => null,
      (error: unknown) => error,
    )

    expect(String(failure)).toMatch(/gone\.git[\s\S]*lost\.git|lost\.git[\s\S]*gone\.git/)
  })

  test('never overwrites a records file it cannot read', async () => {
    const path = requestRemotesPath(root)
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, '{"version": 2, "remotes": "from a newer Ukemi"}')

    await expect(
      recordRemoteRequest(root, { name: 'alice', url: forkUrl }, { number: 1, headBranch: 'a' }),
    ).rejects.toThrow(/cannot read/)

    expect(readFileSync(path, 'utf8')).toContain('newer Ukemi')
    expect(await readRequestRemotes(root)).toEqual([])
  })

  test('forgets the record of a remote removed outside Ukemi', async () => {
    await checkOutFork()
    jj(root, 'git', 'remote', 'remove', 'alice')
    const snapshot = await loadCleanup(repo, [])

    expect(snapshot.requestRemotes[0]).toMatchObject({ isStale: true, checked: true })

    await applyCleanupSteps(repo, cleanupSteps(snapshot, selection(['alice'])))

    expect(await readRequestRemotes(root)).toEqual([])
  })
})
