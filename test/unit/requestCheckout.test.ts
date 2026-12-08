import { describe, expect, test, vi } from 'vitest'
import type { CommandEnv } from '../../src/app/commands/context'
import {
  checkOutRequest,
  forkCloneUrl,
  forkRemoteName,
  parseRequestReference,
  remoteForRepository,
} from '../../src/app/requestCheckout'
import type { ForgeTarget } from '../../src/forge/detect'
import { fetchArgLists } from '../../src/jj/fetchPlan'
import { classifyRequestRemotes } from '../../src/repo/cleanupItems'
import type { RepoModel } from '../../src/repo/repoModel'
import { remoteHeads, withoutRemote, withRemoteRequest } from '../../src/repo/requestRemotes'
import { makeTempDir } from '../helpers/jjFixture'

const github: ForgeTarget = {
  kind: 'github',
  host: 'github.com',
  projectPath: 'o/r',
  remote: 'origin',
}
const gitlab: ForgeTarget = {
  kind: 'gitlab',
  host: 'gitlab.example.com',
  projectPath: 'group/sub/r',
  remote: 'origin',
}

describe('fetchArgLists', () => {
  test('fetches every remote while no request remote is known', () => {
    expect(fetchArgLists(['origin', 'alice'], new Map())).toEqual([
      ['git', 'fetch', '--all-remotes'],
    ])
  })

  test('fetches only the request heads of a request remote', () => {
    expect(
      fetchArgLists(['origin', 'upstream', 'alice'], new Map([['alice', ['feat', 'fix']]])),
    ).toEqual([
      ['git', 'fetch', '--remote', 'exact:"origin"', '--remote', 'exact:"upstream"'],
      [
        'git',
        'fetch',
        '--remote',
        'exact:"alice"',
        '--branch',
        'exact:"feat"',
        '--branch',
        'exact:"fix"',
      ],
    ])
  })

  test('ignores records of remotes that are gone or have no heads', () => {
    expect(
      fetchArgLists(
        ['origin'],
        new Map([
          ['gone', ['feat']],
          ['origin', []],
        ]),
      ),
    ).toEqual([['git', 'fetch', '--all-remotes']])
  })

  test('fetches only request heads when every remote is a request remote', () => {
    expect(fetchArgLists(['alice'], new Map([['alice', ['feat']]]))).toEqual([
      ['git', 'fetch', '--remote', 'exact:"alice"', '--branch', 'exact:"feat"'],
    ])
  })
})

describe('fork remotes', () => {
  const remotes = [
    { name: 'origin', url: 'git@github.com:o/r.git' },
    { name: 'alice', url: 'https://github.com/someone-else/r.git' },
  ]

  test('names the remote after the fork owner, unique among the remotes', () => {
    expect(forkRemoteName('Bob', remotes)).toBe('bob')
    expect(forkRemoteName('alice', remotes)).toBe('alice-2')
    expect(forkRemoteName('group/sub team', remotes)).toBe('group-sub-team')
    expect(forkRemoteName('---', remotes)).toBe('fork')
    expect(forkRemoteName('git', remotes)).toBe('git-2')
  })

  test('finds a remote that already points at the fork, whatever its protocol', () => {
    const found = remoteForRepository(
      [...remotes, { name: 'mine', url: 'git@github.com:Bob/R.git' }],
      { host: 'github.com', projectPath: 'bob/r' },
    )
    expect(found?.name).toBe('mine')
  })

  test('uses the protocol of the main remote, on the forge host only', () => {
    const fork = {
      projectPath: 'bob/r',
      owner: 'bob',
      httpsUrl: 'https://github.com/bob/r.git',
      sshUrl: 'git@github.com:bob/r.git',
    }
    expect(forkCloneUrl(fork, true, 'github.com')).toBe('git@github.com:bob/r.git')
    expect(forkCloneUrl(fork, false, 'github.com')).toBe('https://github.com/bob/r.git')
    expect(
      forkCloneUrl({ ...fork, sshUrl: 'git@evil.example:bob/r.git' }, true, 'github.com'),
    ).toBe('https://github.com/bob/r.git')
    expect(
      forkCloneUrl(
        { ...fork, httpsUrl: '--upload-pack=x', sshUrl: '-oProxyCommand=x' },
        true,
        'github.com',
      ),
    ).toBeNull()
    expect(
      forkCloneUrl(
        { ...fork, httpsUrl: 'ssh://-oProxyCommand=x@github.com/bob/r.git', sshUrl: '' },
        false,
        'github.com',
      ),
    ).toBeNull()
    expect(
      forkCloneUrl({ ...fork, sshUrl: 'git@github.com:other/r.git' }, true, 'github.com'),
    ).toBe('https://github.com/bob/r.git')
  })
})

describe('parseRequestReference', () => {
  test('reads a number', () => {
    expect(parseRequestReference('12', github)).toBe(12)
    expect(parseRequestReference(' #7 ', github)).toBe(7)
  })

  test('reads a request URL of this project', () => {
    expect(parseRequestReference('https://github.com/O/R/pull/42/files', github)).toBe(42)
    expect(
      parseRequestReference('https://gitlab.example.com/group/sub/r/-/merge_requests/3', gitlab),
    ).toBe(3)
  })

  test('refuses other projects, hosts and text', () => {
    expect(parseRequestReference('https://github.com/x/r/pull/42', github)).toBeNull()
    expect(parseRequestReference('https://evil.example/o/r/pull/42', github)).toBeNull()
    expect(parseRequestReference('http://github.com/o/r/pull/42', github)).toBeNull()
    expect(parseRequestReference('fix the bug', github)).toBeNull()
  })

  test('refuses malformed URLs and numbers that do not fit', () => {
    expect(parseRequestReference('https://github.com/o/r/pull/1%E0%A4%A', github)).toBeNull()
    expect(parseRequestReference('99999999999999999999', github)).toBeNull()
    expect(parseRequestReference('#0', github)).toBeNull()
  })
})

describe('request remote records', () => {
  const alice = { name: 'alice', url: 'https://github.com/alice/r.git' }

  test('adds a request to a new or a known remote, once per number', () => {
    const one = withRemoteRequest([], alice, { number: 1, headBranch: 'a' })
    const two = withRemoteRequest(one, alice, { number: 2, headBranch: 'b' })
    const again = withRemoteRequest(two, alice, { number: 1, headBranch: 'a2' })

    expect(one).toEqual([{ ...alice, requests: [{ number: 1, headBranch: 'a' }] }])
    expect(remoteHeads(again).get('alice')).toEqual(['b', 'a2'])
    expect(withoutRemote(again, 'alice')).toEqual([])
  })
})

describe('classifyRequestRemotes', () => {
  const records = [
    {
      name: 'zed',
      url: 'https://github.com/zed/r.git',
      requests: [{ number: 1, headBranch: 'a' }],
    },
    {
      name: 'alice',
      url: 'https://github.com/alice/r.git',
      requests: [
        { number: 2, headBranch: 'b' },
        { number: 3, headBranch: 'c' },
      ],
    },
    {
      name: 'gone',
      url: 'https://github.com/gone/r.git',
      requests: [{ number: 4, headBranch: 'd' }],
    },
  ]

  test('checks a remote once all of its requests are merged or closed', () => {
    const items = classifyRequestRemotes(
      records,
      new Map([
        ['zed', 'https://github.com/zed/r.git'],
        // As jj shows it after an `insteadOf` rewrite to SSH.
        ['alice', 'git@github.com:alice/r.git'],
      ]),
      new Map([
        [1, 'open' as const],
        [2, 'merged' as const],
        [3, 'closed' as const],
      ]),
    )

    expect(items.map((item) => [item.name, item.checked, item.isMissing])).toEqual([
      ['alice', true, false],
      ['gone', true, true],
      ['zed', false, false],
    ])
    expect(items[0]?.detail).toBe('#2 merged, #3 closed')
  })

  test('leaves a remote unchecked while the forge cannot tell', () => {
    const [item] = classifyRequestRemotes(
      [records[0]!],
      new Map([['zed', 'https://github.com/zed/r.git']]),
      new Map(),
    )

    expect(item?.checked).toBe(false)
    expect(item?.detail).toMatch(/^#1: state unknown\. Sign in to GitHub or GitLab/)
  })

  test("treats a remote of the same name with another URL as not Ukemi's", () => {
    const [item] = classifyRequestRemotes(
      [records[0]!],
      new Map([['zed', 'https://github.com/someone/else.git']]),
      new Map([[1, 'open' as const]]),
    )

    expect(item).toMatchObject({ isMissing: true, checked: true })
    expect(item?.detail).toMatch(/points elsewhere/)
  })
})

describe('checkOutRequest', () => {
  function setup() {
    const calls: string[] = []
    const started: unknown[] = []
    const head = {
      number: 7,
      title: 'Fix',
      author: 'ann',
      isDraft: false,
      headBranch: 'fix',
      baseBranch: 'main',
      isFork: false,
      url: 'https://github.com/o/r/pull/7',
      headSha: 'h1',
      headRepository: null,
    }
    const model = {
      root: makeTempDir().dir,
      repo: {
        remotes: async () => [],
        fetch: async () => {
          calls.push('fetch')
        },
        commitIds: async () => ['h1'],
        snapshot: async () => {
          calls.push('snapshot')
        },
        log: async () => [],
        newChange: async () => {
          calls.push('new')
        },
      },
    } as unknown as RepoModel
    const env = {
      forge: {
        target: async () => github,
        client: async () => ({ requestHead: async () => head }),
      },
      ui: { progress: async <T>(_title: string, task: () => Promise<T>) => task(), info: vi.fn() },
      operations: {
        run: async <T>(_title: string, _model: unknown, task: () => Promise<T>) => task(),
      },
      workbench: { startReview: async (_model: unknown, target: unknown) => started.push(target) },
    } as unknown as CommandEnv
    return { env, model, calls, started }
  }

  test('fetches a request for review without moving the working copy', async () => {
    const { env, model, calls, started } = setup()

    await checkOutRequest(env, model, { number: 7, moveWorkingCopy: false })

    expect(calls).toEqual(['fetch'])
    expect(started).toEqual([
      expect.objectContaining({ number: 7, headSha: 'h1', previous: null, reviewChangeId: null }),
    ])
  })

  test('starts a new change on the head when checking out', async () => {
    const { env, model, calls } = setup()

    await checkOutRequest(env, model, { number: 7, moveWorkingCopy: true })

    expect(calls).toEqual(['fetch', 'snapshot', 'new'])
  })
})
