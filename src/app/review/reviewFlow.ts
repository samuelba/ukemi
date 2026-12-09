import type { ForgeClient } from '../../forge/types'
import { bookmarkRevision, commitSetRevset } from '../../jj/revsets'
import { dropRequestRemote } from '../../repo/loadCleanup'
import type { RepoModel } from '../../repo/repoModel'
import { readRequestRemotes } from '../../repo/requestRemotes'
import type { CommandEnv } from '../commands/context'
import { confirm } from '../ui'
import type { PreviousChange, ReviewTarget } from './reviewSession'

// The forge's head of the request when it is no longer the reviewed one.
export async function movedHead(
  client: ForgeClient | null,
  target: ReviewTarget,
): Promise<string | null> {
  if (!client?.requestHead) {
    return null
  }
  const head = await client.requestHead(target.number)
  return head.headSha && head.headSha !== target.headSha ? head.headSha : null
}

export interface FetchedReview {
  target: ReviewTarget
  // The untouched review change moved onto the new head with it.
  movedWorkingCopy: boolean
}

export interface RequestBranches {
  headRemote: string
  headBranch: string
  baseRemote: string
  baseBranch: string
}

// Fetches a request's head and base branches, and returns the head's commit.
export async function fetchRequestHead(
  repo: RepoModel['repo'],
  branches: RequestBranches,
): Promise<string> {
  const { headRemote, headBranch, baseRemote, baseBranch } = branches
  if (headRemote === baseRemote) {
    await repo.fetch({ remote: headRemote, branches: [headBranch, baseBranch] })
  } else {
    await repo.fetch({ remote: headRemote, branches: [headBranch] })
    await repo.fetch({ remote: baseRemote, branches: [baseBranch] })
  }
  const [headSha] = await repo.commitIds(`present(${bookmarkRevision(headBranch, headRemote)})`)
  if (!headSha) {
    throw new Error(
      `the branch ${headBranch} is not on remote ${headRemote}; the request may be merged or closed and its branch deleted`,
    )
  }
  return headSha
}

// Fetches the request again. A review change without edits follows the head; one with edits stays.
export async function fetchReviewHead(
  model: RepoModel,
  target: ReviewTarget,
): Promise<FetchedReview> {
  const repo = model.repo
  const headSha = await fetchRequestHead(repo, target)
  await repo.snapshot()
  const [current] = await repo.log('@', 1)
  const isUntouched =
    current !== undefined &&
    current.changeId === target.reviewChangeId &&
    current.isEmpty &&
    current.description.trim() === '' &&
    current.parents.length === 1 &&
    current.parents[0] === target.headSha
  if (headSha === target.headSha || !isUntouched) {
    return { target: { ...target, headSha }, movedWorkingCopy: false }
  }
  await repo.newChange([headSha])
  const [moved] = await repo.log('@', 1)
  return {
    target: { ...target, headSha, reviewChangeId: moved?.changeId ?? null },
    movedWorkingCopy: true,
  }
}

// A review started over another one keeps the way back to the change before the first, when the
// new one started from the first one's change or left the working copy where it was.
export function carryPrevious(current: ReviewTarget | null, next: ReviewTarget): ReviewTarget {
  if (!current?.previous) {
    return next
  }
  const fromCurrent = next.previous === null || next.previous.changeId === current.reviewChangeId
  return fromCurrent ? { ...next, previous: current.previous } : next
}

export type ReturnResult = 'returned' | 'divergent' | 'gone'

// Edits the change again. A change that turned immutable gets a new change on it, and one jj
// dropped as empty gets a new change on its parents.
export async function returnToPrevious(
  model: RepoModel,
  previous: PreviousChange,
): Promise<ReturnResult> {
  const repo = model.repo
  const commitIds = await repo.commitIds(`present(change_id(${previous.changeId}))`)
  const [commitId] = commitIds
  if (commitIds.length > 1) {
    return 'divergent'
  }
  if (commitId) {
    const isMutable = (await repo.commitIds(`${commitId} & mutable()`)).length > 0
    await (isMutable ? repo.edit(commitId) : repo.newChange([commitId]))
    return 'returned'
  }
  if (previous.parentIds.length === 0) {
    return 'gone'
  }
  // A hidden parent still resolves by its commit id, but it was rewritten or abandoned.
  const visible = await repo.commitIds(
    `present(${commitSetRevset(previous.parentIds)}) & ::visible_heads()`,
  )
  if (visible.length !== previous.parentIds.length) {
    return 'gone'
  }
  await repo.newChange(previous.parentIds)
  return 'returned'
}

// The fork remote Ukemi added for this request alone.
export async function soleRequestRemote(
  root: string,
  target: ReviewTarget,
): Promise<string | null> {
  if (target.headRemote === target.baseRemote) {
    return null
  }
  const records = await readRequestRemotes(root)
  const record = records.find((remote) => remote.name === target.headRemote)
  const isSole =
    record !== undefined && record.requests.every((request) => request.number === target.number)
  return isSole ? record.name : null
}

async function offerReturn(env: CommandEnv, model: RepoModel, target: ReviewTarget) {
  const previous = target.previous
  if (!previous) {
    return
  }
  const agreed = await confirm(
    env.ui,
    `Return to the change you were on before #${target.number}?`,
    'Return',
    'The review change is dropped if it has no edits and no description.',
  )
  if (!agreed) {
    return
  }
  const returned = await env.operations.run('Return to previous change', model, () =>
    returnToPrevious(model, previous),
  )
  if (returned === 'gone') {
    void env.ui.warn('Ukemi: the change you were on before the review is no longer there.')
  } else if (returned === 'divergent') {
    void env.ui.warn(
      'Ukemi: the change you were on before the review is divergent. Pick one of its commits in the graph.',
    )
  }
}

async function offerRemoteRemoval(env: CommandEnv, model: RepoModel, target: ReviewTarget) {
  const name = await soleRequestRemote(model.root, target)
  if (!name) {
    return
  }
  const agreed = await confirm(
    env.ui,
    `Remove remote "${name}"?`,
    'Remove Remote',
    `Ukemi added it to check out #${target.number}. Its commits leave the graph unless a change of yours is built on them.`,
  )
  if (agreed) {
    await env.operations.run(`Remove remote ${name}`, model, () =>
      dropRequestRemote(model.repo, name),
    )
  }
}

export async function endReview(
  env: CommandEnv,
  model: RepoModel,
  target: ReviewTarget,
): Promise<void> {
  await offerReturn(env, model, target)
  await offerRemoteRemoval(env, model, target)
}
