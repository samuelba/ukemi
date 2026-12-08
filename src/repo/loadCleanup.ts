import { existsSync } from 'node:fs'
import {
  UNDESCRIBED_LIMIT,
  type CleanupBookmark,
  type CleanupRequestRemote,
  type CleanupRequestState,
  type CleanupSnapshot,
} from '../../shared/cleanup'
import type { JjRepo } from '../jj/repo'
import { commitSetRevset, confirmedRevset } from '../jj/revsets'
import { forgetRequestRemote, readRequestRemotes } from './requestRemotes'
import {
  bookmarkAbandonRevset,
  classifyBookmarks,
  classifyRequestRemotes,
  requestRemoteAbandonRevset,
  classifyDeletedBookmarks,
  classifyDivergent,
  classifyUndescribed,
  classifyWorkspaces,
  type CleanupStep,
  type DivergentCommit,
  type UndescribedCommit,
} from './cleanupItems'
import { isCurrentWorkspace, isWorkspaceOpen } from './workspaceItems'
import { deleteWorkspaceFolder, holdsRepositoryStore } from './workspaceFolder'

const DIVERGENT_REVSET = 'divergent() | children(divergent())'
// jj string escapes `\\` to one backslash, so the regex is `^\s*$`.
const UNDESCRIBED_REVSET = 'description(regex:"^\\\\s*$") ~ @ ~ root()'

function divergentCommit(commit: {
  changeId: string
  changePrefix: string
  commitId: string
  commitPrefix: string
  parents: string[]
  description: string
  committer: { timestamp: string }
  isWorkingCopy: boolean
  isImmutable: boolean
  isDivergent: boolean
}): DivergentCommit {
  return {
    changeId: commit.changeId,
    changePrefix: commit.changePrefix,
    commitId: commit.commitId,
    commitPrefix: commit.commitPrefix,
    parents: commit.parents,
    description: commit.description,
    timestamp: commit.committer.timestamp,
    isWorkingCopy: commit.isWorkingCopy,
    isImmutable: commit.isImmutable,
    isDivergent: commit.isDivergent,
  }
}

function undescribedCommit(commit: {
  changePrefix: string
  commitId: string
  commitPrefix: string
  description: string
  committer: { timestamp: string }
  isWorkingCopy: boolean
  isEmpty: boolean
  isImmutable: boolean
}): UndescribedCommit {
  return {
    changePrefix: commit.changePrefix,
    commitId: commit.commitId,
    commitPrefix: commit.commitPrefix,
    description: commit.description,
    timestamp: commit.committer.timestamp,
    isWorkingCopy: commit.isWorkingCopy,
    isEmpty: commit.isEmpty,
    isImmutable: commit.isImmutable,
  }
}

async function withAbandonCommits(
  repo: JjRepo,
  bookmarks: readonly CleanupBookmark[],
): Promise<CleanupBookmark[]> {
  return Promise.all(
    bookmarks.map(async (bookmark) => {
      if (bookmark.reason === 'merged') {
        return bookmark
      }
      const abandonCommitIds = await repo.commitIds(bookmarkAbandonRevset(bookmark.name))
      return { ...bookmark, abandonCommitIds }
    }),
  )
}

async function undescribedBlockedIds(
  repo: JjRepo,
  commitIds: readonly string[],
): Promise<ReadonlySet<string>> {
  if (commitIds.length === 0) {
    return new Set()
  }
  const blocked = await repo.commitIds(`(${commitIds.join('|')}) & parents(immutable())`)
  return new Set(blocked)
}

export type RequestStates = (
  numbers: readonly number[],
) => Promise<ReadonlyMap<number, CleanupRequestState>>

const NO_REQUEST_STATES: RequestStates = async () => new Map()

async function loadRequestRemotes(
  repo: JjRepo,
  requestStates: RequestStates,
): Promise<CleanupRequestRemote[]> {
  const records = await readRequestRemotes(repo.root)
  if (records.length === 0) {
    return []
  }
  const numbers = records.flatMap((record) => record.requests.map((request) => request.number))
  const [remotes, states] = await Promise.all([
    repo.remotes(),
    requestStates(numbers).catch(() => new Map<number, CleanupRequestState>()),
  ])
  const urls = new Map(remotes.map((remote) => [remote.name, remote.url]))
  const items = classifyRequestRemotes(records, urls, states)
  return Promise.all(
    items.map(async (item) =>
      item.isMissing
        ? item
        : {
            ...item,
            abandonCommitIds: await repo.commitIds(requestRemoteAbandonRevset(item.name)),
          },
    ),
  )
}

export async function loadCleanup(
  repo: JjRepo,
  openFolders: readonly string[],
  requestStates: RequestStates = NO_REQUEST_STATES,
): Promise<CleanupSnapshot> {
  const [bookmarks, workspaces, commits, undescribed, trunkName, requestRemotes] =
    await Promise.all([
      repo.bookmarkList(),
      repo.workspaces(),
      repo.log(DIVERGENT_REVSET),
      repo.log(UNDESCRIBED_REVSET, UNDESCRIBED_LIMIT),
      repo.trunkBookmark(),
      loadRequestRemotes(repo, requestStates),
    ])
  const undescribedCommits = undescribed.map(undescribedCommit)
  const listed = classifyUndescribed(undescribedCommits)
  const blockedIds = await undescribedBlockedIds(
    repo,
    listed.filter((commit) => !commit.isImmutable).map((commit) => commit.commitId),
  )
  return {
    bookmarks: await withAbandonCommits(repo, classifyBookmarks(bookmarks, trunkName)),
    deletedBookmarks: classifyDeletedBookmarks(bookmarks),
    workspaces: classifyWorkspaces(
      workspaces.map((workspace) => ({
        name: workspace.name,
        description: workspace.description,
        isEmpty: workspace.isEmpty,
        isCurrent: isCurrentWorkspace(workspace, repo.root),
        isOpen: workspace.root !== null && isWorkspaceOpen(workspace.root, openFolders),
        rootMissing: workspace.root === null || !existsSync(workspace.root),
        holdsRepository: workspace.root !== null && holdsRepositoryStore(workspace.root),
        root: workspace.root,
      })),
      repo.root,
    ),
    divergent: classifyDivergent(commits.map(divergentCommit)),
    undescribed: classifyUndescribed(undescribedCommits, blockedIds),
    undescribedTruncated: undescribed.length === UNDESCRIBED_LIMIT,
    requestRemotes,
  }
}

// The commits are checked again first: a change the user started on one since the panel loaded
// keeps it. They turn mutable once the remote and its bookmarks are gone.
async function removeRequestRemote(
  repo: JjRepo,
  step: Extract<CleanupStep, { kind: 'removeRequestRemote' }>,
): Promise<void> {
  if (!step.isMissing) {
    const ids =
      step.abandonCommitIds.length > 0
        ? await repo.commitIds(
            confirmedRevset(requestRemoteAbandonRevset(step.name), step.abandonCommitIds),
          )
        : []
    await repo.removeRemote(step.name)
    if (ids.length > 0) {
      await repo.abandon(`(${commitSetRevset(ids)}) & mutable()`)
    }
  }
  await forgetRequestRemote(repo.root, step.name)
}

// Removes a remote Ukemi added for requests, with the commits only it held.
export async function dropRequestRemote(repo: JjRepo, name: string): Promise<void> {
  const remotes = await repo.remotes()
  const isMissing = !remotes.some((remote) => remote.name === name)
  const abandonCommitIds = isMissing ? [] : await repo.commitIds(requestRemoteAbandonRevset(name))
  await removeRequestRemote(repo, {
    kind: 'removeRequestRemote',
    name,
    isMissing,
    abandonCommitIds,
  })
}

export async function applyCleanupSteps(
  repo: JjRepo,
  steps: readonly CleanupStep[],
): Promise<void> {
  for (const step of steps) {
    switch (step.kind) {
      case 'pushDeletedBookmark':
        await repo.push(step.name)
        break
      case 'forgetBookmark':
        await repo.forgetCleanupBookmark(step.name)
        break
      case 'rebase':
        await repo.rebase(step.revset, step.onto, 'source')
        break
      case 'abandon':
        await repo.abandon(step.revset)
        break
      case 'snapshotWorkspace':
        await repo.snapshotWorkspace(step.root)
        break
      case 'forgetWorkspace':
        await repo.forgetWorkspace(step.name)
        break
      case 'deleteWorkspaceFiles':
        await deleteWorkspaceFolder(repo.root, step.root)
        break
      case 'removeRequestRemote':
        await removeRequestRemote(repo, step)
        break
    }
  }
}
