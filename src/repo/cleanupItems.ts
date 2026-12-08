import { resolve } from 'node:path'
import type {
  CleanupBookmark,
  CleanupDeletedBookmark,
  CleanupDivergence,
  CleanupRemoteRequest,
  CleanupRequestRemote,
  CleanupRequestState,
  CleanupRevision,
  CleanupSelection,
  CleanupSnapshot,
  CleanupUndescribed,
  CleanupWorkspace,
} from '../../shared/cleanup'
import { parseRemoteUrl } from '../forge/remoteUrl'
import { quoteRevsetString } from '../jj/revsets'
import { firstLine } from '../util/text'
import { sameFolder } from './workspaceItems'
import { isInside } from '../util/paths'

const GIT_REMOTE = 'git'

export interface BookmarkRecord {
  name: string
  remote: string | null
  present: boolean
  conflict: boolean
  tracked: boolean
  description: string
  inTrunk: boolean
}

export interface WorkspaceRecord {
  name: string
  description: string
  isEmpty: boolean
  isCurrent: boolean
  isOpen: boolean
  rootMissing: boolean
  // The folder keeps the repository itself, see holdsRepositoryStore.
  holdsRepository: boolean
  root: string | null
}

export interface DivergentCommit {
  changeId: string
  changePrefix: string
  commitId: string
  commitPrefix: string
  parents: readonly string[]
  description: string
  timestamp: string
  isWorkingCopy: boolean
  isImmutable: boolean
  isDivergent: boolean
}

export interface UndescribedCommit {
  changePrefix: string
  commitId: string
  commitPrefix: string
  description: string
  timestamp: string
  isWorkingCopy: boolean
  isEmpty: boolean
  isImmutable: boolean
}

export type CleanupStep =
  | { kind: 'pushDeletedBookmark'; name: string }
  | { kind: 'forgetBookmark'; name: string; includeGit: boolean }
  | { kind: 'rebase'; revset: string; onto: string }
  | { kind: 'abandon'; revset: string }
  | { kind: 'snapshotWorkspace'; root: string }
  | { kind: 'forgetWorkspace'; name: string }
  | { kind: 'deleteWorkspaceFiles'; root: string }
  | {
      kind: 'removeRequestRemote'
      name: string
      isMissing: boolean
      // What the panel showed. Only those of them that still qualify are abandoned.
      abandonCommitIds: readonly string[]
    }

export interface RequestRemoteRecord {
  name: string
  url: string
  requests: readonly { number: number; headBranch: string }[]
}

// The commits that only this remote's bookmarks keep visible. Removing a remote leaves its
// fetched commits in the graph, so they are abandoned with it. A change of the user's built on
// one of them keeps it, and so does anything another bookmark or a working copy holds.
export function requestRemoteAbandonRevset(remote: string): string {
  const name = quoteRevsetString(remote)
  const held = `remote_bookmarks(remote=exact:${name})`
  const kept = [
    `visible_heads() ~ ::${held}`,
    'bookmarks()',
    `remote_bookmarks(remote=~exact:${name})`,
    'tags()',
    'working_copies()',
    'present(trunk())',
  ].join(' | ')
  return `::${held} ~ ::(${kept})`
}

function requestRemoteDetail(requests: readonly CleanupRemoteRequest[]): string {
  if (requests.length === 0) {
    return 'No requests checked out from it.'
  }
  if (requests.every((request) => request.state === 'unknown')) {
    const numbers = requests.map((request) => `#${request.number}`).join(', ')
    return `${numbers}: state unknown. Sign in to GitHub or GitLab, or check your connection, to see whether they are merged.`
  }
  return requests.map((request) => `#${request.number} ${request.state}`).join(', ')
}

// jj shows a remote's URL after git's `insteadOf` rewrites, which may change its protocol.
function sameRemoteUrl(live: string, recorded: string): boolean {
  if (live.trim() === recorded.trim()) {
    return true
  }
  const a = parseRemoteUrl(live)
  const b = parseRemoteUrl(recorded)
  return (
    a !== null &&
    b !== null &&
    a.host === b.host &&
    a.projectPath.toLowerCase() === b.projectPath.toLowerCase()
  )
}

function staleDetail(liveUrl: string | undefined): string {
  return liveUrl === undefined
    ? 'The remote was already removed.'
    : 'A remote of this name now points elsewhere. It stays; only the record goes.'
}

// Only remotes Ukemi added are listed. One is checked when all of its requests are closed or
// merged, or when it is no longer the remote Ukemi added.
export function classifyRequestRemotes(
  records: readonly RequestRemoteRecord[],
  remoteUrls: ReadonlyMap<string, string>,
  states: ReadonlyMap<number, CleanupRequestState>,
): CleanupRequestRemote[] {
  return records
    .map((record) => {
      const requests = record.requests.map((request) => ({
        number: request.number,
        headBranch: request.headBranch,
        state: states.get(request.number) ?? ('unknown' as const),
      }))
      const liveUrl = remoteUrls.get(record.name)
      const isMissing = liveUrl === undefined || !sameRemoteUrl(liveUrl, record.url)
      const isDone =
        requests.length > 0 &&
        requests.every((request) => request.state === 'merged' || request.state === 'closed')
      return {
        name: record.name,
        url: record.url,
        requests,
        detail: isMissing ? staleDetail(liveUrl) : requestRemoteDetail(requests),
        checked: isMissing || isDone,
        isMissing,
        abandonCommitIds: [],
      }
    })
    .sort(byName)
}

function requestRemoteSteps(snapshot: CleanupSnapshot, selection: CleanupSelection): CleanupStep[] {
  const names = new Set(selection.requestRemotes)
  return snapshot.requestRemotes
    .filter((remote) => names.has(remote.name))
    .map((remote) => ({
      kind: 'removeRequestRemote' as const,
      name: remote.name,
      isMissing: remote.isMissing,
      abandonCommitIds: remote.isMissing ? [] : remote.abandonCommitIds,
    }))
}

function byName(left: { name: string }, right: { name: string }): number {
  return left.name.localeCompare(right.name)
}

function trackedRemotesDeleted(name: string, rows: readonly BookmarkRecord[]): boolean {
  const tracked = rows.filter(
    (row) => row.name === name && row.remote !== null && row.remote !== GIT_REMOTE && row.tracked,
  )
  return tracked.length > 0 && tracked.every((row) => !row.present)
}

function hasGitRemote(name: string, rows: readonly BookmarkRecord[]): boolean {
  return rows.some((row) => row.name === name && row.remote === GIT_REMOTE && row.present)
}

function bookmarkFields(
  local: BookmarkRecord,
  rows: readonly BookmarkRecord[],
): Pick<CleanupBookmark, 'hasGitRemote' | 'abandonCommitIds'> {
  return { hasGitRemote: hasGitRemote(local.name, rows), abandonCommitIds: [] }
}

export function bookmarkAbandonRevset(name: string): string {
  const exact = `bookmarks(exact:${quoteRevsetString(name)})`
  return `::${exact} ~ ::(trunk() | (bookmarks() ~ ${exact})) ~ immutable() ~ @`
}

function bookmarkItem(
  local: BookmarkRecord,
  rows: readonly BookmarkRecord[],
  trunkName: string | null,
): CleanupBookmark | null {
  const description = firstLine(local.description)
  const fields = bookmarkFields(local, rows)
  if (trackedRemotesDeleted(local.name, rows)) {
    return {
      name: local.name,
      reason: 'deleted-remote',
      detail: 'Remote bookmark was deleted.',
      description,
      checked: true,
      ...fields,
    }
  }
  if (local.conflict) {
    return {
      name: local.name,
      reason: 'conflict',
      detail: 'Bookmark is conflicted.',
      description,
      checked: false,
      ...fields,
    }
  }
  if (local.inTrunk) {
    const where = trunkName ? `Already in trunk (${trunkName}).` : 'Already in trunk.'
    return {
      name: local.name,
      reason: 'merged',
      detail: where,
      description,
      checked: true,
      ...fields,
    }
  }
  return null
}

export function classifyBookmarks(
  rows: readonly BookmarkRecord[],
  trunkName: string | null,
): CleanupBookmark[] {
  const locals = rows
    .filter((row) => row.remote === null && row.present)
    .filter((row) => trunkName === null || row.name !== trunkName)
    .sort(byName)
  const items: CleanupBookmark[] = []
  for (const local of locals) {
    const item = bookmarkItem(local, rows, trunkName)
    if (item) {
      items.push(item)
    }
  }
  return items
}

function liveTrackedRemotes(name: string, rows: readonly BookmarkRecord[]): string[] {
  return [
    ...new Set(
      rows.flatMap((row) =>
        row.name === name &&
        row.remote !== null &&
        row.remote !== GIT_REMOTE &&
        row.tracked &&
        row.present
          ? [row.remote]
          : [],
      ),
    ),
  ].sort((left, right) => left.localeCompare(right))
}

function deletedDetail(name: string, remotes: readonly string[]): string {
  if (remotes.length === 0) {
    return 'No remote bookmark.'
  }
  return `Push deletes ${remotes.map((remote) => `${name}@${remote}`).join(', ')}.`
}

export function classifyDeletedBookmarks(
  rows: readonly BookmarkRecord[],
): CleanupDeletedBookmark[] {
  return rows
    .filter((row) => row.remote === null && !row.present)
    .sort(byName)
    .map((row) => {
      const remotes = liveTrackedRemotes(row.name, rows)
      return {
        name: row.name,
        remotes,
        detail: deletedDetail(row.name, remotes),
        checked: true,
        canDeleteRemote: remotes.length > 0,
      }
    })
}

function isBlank(text: string): boolean {
  return firstLine(text).length === 0
}

function isVirtualRoot(commitId: string): boolean {
  return /^0+$/.test(commitId)
}

export function classifyUndescribed(
  commits: readonly UndescribedCommit[],
  blockedIds: ReadonlySet<string> = new Set(),
): CleanupUndescribed[] {
  return commits
    .filter(
      (commit) =>
        !commit.isWorkingCopy && !isVirtualRoot(commit.commitId) && isBlank(commit.description),
    )
    .map((commit) => ({
      commitId: commit.commitId,
      changePrefix: commit.changePrefix,
      commitPrefix: commit.commitPrefix,
      timestamp: commit.timestamp,
      isEmpty: commit.isEmpty,
      isImmutable: commit.isImmutable,
      canAbandon: !commit.isImmutable && !blockedIds.has(commit.commitId),
    }))
}

function workspaceDetail(row: WorkspaceRecord): string {
  if (row.rootMissing) {
    return 'Working copy folder is missing.'
  }
  if (row.isEmpty) {
    return '(empty)'
  }
  const line = firstLine(row.description)
  return line.length > 0 ? line : '(no description)'
}

export function removableWorkspaceFolder(repoRoot: string, root: string | null): string | null {
  if (root === null) {
    return null
  }
  const target = resolve(root)
  const repo = resolve(repoRoot)
  if (target === repo || isInside(target, repo)) {
    return null
  }
  return target
}

export function canDeleteWorkspaceFiles(repoRoot: string, row: WorkspaceRecord): boolean {
  return (
    !row.rootMissing &&
    !row.holdsRepository &&
    removableWorkspaceFolder(repoRoot, row.root) !== null
  )
}

export function classifyWorkspaces(
  rows: readonly WorkspaceRecord[],
  repoRoot: string,
): CleanupWorkspace[] {
  return rows
    .filter((row) => !row.isCurrent && !row.isOpen)
    .sort(byName)
    .map((row) => ({
      name: row.name,
      detail: workspaceDetail(row),
      checked: row.rootMissing,
      root: row.root,
      canDeleteFiles: canDeleteWorkspaceFiles(repoRoot, row),
    }))
}

function childCommitIds(commitId: string, commits: readonly DivergentCommit[]): string[] {
  return [
    ...new Set(
      commits
        .filter((commit) => commit.commitId !== commitId && commit.parents.includes(commitId))
        .map((commit) => commit.commitId),
    ),
  ]
}

function toRevision(commit: DivergentCommit, commits: readonly DivergentCommit[]): CleanupRevision {
  const children = childCommitIds(commit.commitId, commits)
  const hasImmutableChild = commits.some(
    (other) => other.parents.includes(commit.commitId) && other.isImmutable,
  )
  return {
    commitId: commit.commitId,
    commitPrefix: commit.commitPrefix,
    description: firstLine(commit.description),
    timestamp: commit.timestamp,
    isWorkingCopy: commit.isWorkingCopy,
    canDrop: !commit.isImmutable && !hasImmutableChild,
    checked: false,
    childCommitIds: children,
  }
}

function byNewest(left: CleanupRevision, right: CleanupRevision): number {
  if (left.timestamp !== right.timestamp) {
    return left.timestamp < right.timestamp ? 1 : -1
  }
  return left.commitId.localeCompare(right.commitId)
}

function isValidKeep(commitId: string, revisions: readonly CleanupRevision[]): boolean {
  return revisions.every((revision) => revision.commitId === commitId || revision.canDrop)
}

function defaultKeep(revisions: readonly CleanupRevision[]): string {
  const valid = revisions.filter((revision) => isValidKeep(revision.commitId, revisions))
  const pool = valid.length > 0 ? valid : revisions
  const workingCopy = pool.find((revision) => revision.isWorkingCopy)
  if (workingCopy) {
    return workingCopy.commitId
  }
  return [...pool].sort(byNewest)[0]?.commitId ?? ''
}

export function classifyDivergent(commits: readonly DivergentCommit[]): CleanupDivergence[] {
  const divergent = commits.filter((commit) => commit.isDivergent)
  const changeIds = [...new Set(divergent.map((commit) => commit.changeId))].sort((a, b) =>
    a.localeCompare(b),
  )
  return changeIds.map((changeId) => {
    const members = divergent.filter((commit) => commit.changeId === changeId)
    const revisions = members.map((commit) => toRevision(commit, commits)).sort(byNewest)
    const keep = defaultKeep(revisions)
    return {
      changeId,
      changePrefix: members[0]?.changePrefix ?? changeId.slice(0, 8),
      revisions: revisions.map((revision) => ({
        ...revision,
        checked: revision.canDrop && revision.commitId !== keep,
      })),
    }
  })
}

function survivorTarget(revisions: readonly CleanupRevision[]): string | null {
  const workingCopy = revisions.find((revision) => revision.isWorkingCopy)
  if (workingCopy) {
    return workingCopy.commitId
  }
  return [...revisions].sort(byNewest)[0]?.commitId ?? null
}

function divergentSteps(group: CleanupDivergence, dropIds: ReadonlySet<string>): CleanupStep[] {
  const dropping = group.revisions.filter(
    (revision) => revision.canDrop && dropIds.has(revision.commitId),
  )
  if (dropping.length === 0) {
    return []
  }
  const droppingIds = new Set(dropping.map((revision) => revision.commitId))
  const onto = survivorTarget(
    group.revisions.filter((revision) => !droppingIds.has(revision.commitId)),
  )
  const rebases: CleanupStep[] = []
  if (onto) {
    for (const revision of dropping) {
      const move = revision.childCommitIds.filter((id) => id !== onto && !droppingIds.has(id))
      if (move.length > 0) {
        rebases.push({ kind: 'rebase', revset: move.join('|'), onto })
      }
    }
  }
  return [
    ...rebases,
    ...dropping.map((revision) => ({ kind: 'abandon' as const, revset: revision.commitId })),
  ]
}

function deletedBookmarkSteps(
  snapshot: CleanupSnapshot,
  selection: CleanupSelection,
): CleanupStep[] {
  const selected = new Set(selection.deletedBookmarks)
  const pushNames = new Set(selection.deleteRemote)
  const steps: CleanupStep[] = []
  for (const bookmark of snapshot.deletedBookmarks) {
    if (!selected.has(bookmark.name)) {
      continue
    }
    if (bookmark.canDeleteRemote && pushNames.has(bookmark.name)) {
      steps.push({ kind: 'pushDeletedBookmark', name: bookmark.name })
    } else {
      steps.push({ kind: 'forgetBookmark', name: bookmark.name, includeGit: false })
    }
  }
  return steps
}

function bookmarkAbandonStep(
  snapshot: CleanupSnapshot,
  selection: CleanupSelection,
): CleanupStep[] {
  const names = new Set(selection.abandonBookmarkCommits)
  const selected = new Set(selection.bookmarks)
  const ids = [
    ...new Set(
      snapshot.bookmarks.flatMap((bookmark) =>
        selected.has(bookmark.name) && names.has(bookmark.name) ? bookmark.abandonCommitIds : [],
      ),
    ),
  ]
  return ids.length === 0 ? [] : [{ kind: 'abandon', revset: ids.join('|') }]
}

function undescribedAbandonStep(
  snapshot: CleanupSnapshot,
  selection: CleanupSelection,
): CleanupStep[] {
  const selected = new Set(selection.undescribed)
  const ids = snapshot.undescribed
    .filter((commit) => commit.canAbandon && selected.has(commit.commitId))
    .map((commit) => commit.commitId)
  return ids.length === 0 ? [] : [{ kind: 'abandon', revset: ids.join('|') }]
}

export function forgottenWorkspaceRoots(
  snapshot: CleanupSnapshot,
  selection: CleanupSelection,
  activeRoot: string,
): string[] {
  const names = new Set(selection.workspaces)
  return snapshot.workspaces.flatMap((workspace) => {
    if (!names.has(workspace.name) || workspace.root === null) {
      return []
    }
    if (sameFolder(workspace.root, activeRoot)) {
      return []
    }
    return [workspace.root]
  })
}

function workspaceSteps(snapshot: CleanupSnapshot, selection: CleanupSelection): CleanupStep[] {
  const names = new Set(selection.workspaces)
  const deleteFiles = new Set(selection.deleteWorkspaceFiles)
  const snapshots: CleanupStep[] = []
  const forgets: CleanupStep[] = []
  const deletes: CleanupStep[] = []
  for (const workspace of snapshot.workspaces) {
    if (!names.has(workspace.name)) {
      continue
    }
    forgets.push({ kind: 'forgetWorkspace', name: workspace.name })
    if (deleteFiles.has(workspace.name) && workspace.canDeleteFiles && workspace.root !== null) {
      // Edits not yet snapshotted would be lost with the folder. The snapshot keeps them in the
      // workspace's change, which stays after the workspace is forgotten.
      snapshots.push({ kind: 'snapshotWorkspace', root: workspace.root })
      deletes.push({ kind: 'deleteWorkspaceFiles', root: workspace.root })
    }
  }
  return [...snapshots, ...forgets, ...deletes]
}

export function cleanupSteps(
  snapshot: CleanupSnapshot,
  selection: CleanupSelection,
): CleanupStep[] {
  const bookmarkNames = new Set(selection.bookmarks)
  const dropIds = new Set(selection.divergent)
  const deleted = deletedBookmarkSteps(snapshot, selection)
  const forgets: CleanupStep[] = []
  for (const bookmark of snapshot.bookmarks) {
    if (bookmarkNames.has(bookmark.name)) {
      forgets.push({
        kind: 'forgetBookmark',
        name: bookmark.name,
        includeGit: bookmark.hasGitRemote,
      })
    }
  }
  return [
    ...bookmarkAbandonStep(snapshot, selection),
    ...deleted.filter((step) => step.kind === 'pushDeletedBookmark'),
    ...forgets,
    ...deleted.filter((step) => step.kind === 'forgetBookmark'),
    ...snapshot.divergent.flatMap((group) => divergentSteps(group, dropIds)),
    ...undescribedAbandonStep(snapshot, selection),
    ...workspaceSteps(snapshot, selection),
    ...requestRemoteSteps(snapshot, selection),
  ]
}
