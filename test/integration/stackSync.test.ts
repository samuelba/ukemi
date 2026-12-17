import { join } from 'node:path'
import { afterEach, beforeEach, expect, test } from 'vitest'
import type { RequestBadge } from '../../shared/protocol'
import { syncStacks } from '../../src/app/stackSync'
import type { ForgeClient } from '../../src/forge/types'
import { RepoModel } from '../../src/repo/repoModel'
import { NULL_LOGGER } from '../../src/util/logger'
import { initRepo, jj, makeRepo, makeTempDir, type Fixture } from '../helpers/jjFixture'

let fixture: Fixture
let model: RepoModel

beforeEach(async () => {
  fixture = makeTempDir()
  const root = join(fixture.dir, 'repo')
  initRepo(root)
  jj(root, 'describe', '-m', 'bottom')
  jj(root, 'bookmark', 'set', 'bottom', '-r', '@')
  // Beside the bottom, so only the finished request says that the top needs a new base.
  jj(root, 'new', 'root()', '-m', 'top')
  jj(root, 'bookmark', 'set', 'top', '-r', '@')
  model = new RepoModel(makeRepo(root), NULL_LOGGER)
  await model.refresh()
})

afterEach(() => fixture.cleanup())

function request(overrides: Partial<RequestBadge>): RequestBadge {
  return {
    number: 1,
    title: 'Request',
    url: 'https://github.com/o/r/pull/1',
    state: 'open',
    ci: 'none',
    isMine: true,
    checks: [],
    headBranch: 'bottom',
    baseBranch: 'main',
    ...overrides,
  }
}

test('points a request at the trunk when the request of its base is closed and not shown', async () => {
  model.setForge({ kind: 'github', host: 'github.com', isSignedIn: true }, [
    request({ number: 1, state: 'closed' }),
    request({ number: 2, headBranch: 'top', baseBranch: 'bottom' }),
  ])
  expect(model.graph?.commits.flatMap((c) => c.requests.map((r) => r.number))).toEqual([2])
  const updates: [number, string][] = []
  const client = {
    updateRequestBase: async (number: number, base: string) => {
      updates.push([number, base])
    },
  } as unknown as ForgeClient

  const result = await syncStacks(model, client, NULL_LOGGER, { push: false, nativeStacks: false })

  expect(updates).toEqual([[2, 'main']])
  expect(result.retargeted).toEqual([{ number: 2, from: 'bottom', to: 'main' }])
})
