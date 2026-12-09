import { readFile } from 'node:fs/promises'
import { resolve, sep } from 'node:path'
import * as vscode from 'vscode'
import type { ForgeKind } from '../../../shared/protocol'
import {
  anchorThreads,
  type LoadedReview,
  type ReviewTarget,
  type ThreadAnchor,
} from '../../app/review/reviewSession'
import { requestFileAt, type ViewState } from '../../app/review/viewedFiles'
import type { DiffSide, PendingReviewApi, Reaction } from '../../forge/types'
import type { RepoModel } from '../../repo/repoModel'
import { isInside, relativeInside } from '../../util/paths'
import { revisionOf } from '../diff'

export interface Session {
  model: RepoModel
  target: ReviewTarget
  review: LoadedReview
  forgeKind: ForgeKind
  // The signed-in user's pending review. Null when the forge or its client cannot write one.
  api: PendingReviewApi | null
  viewStates: Map<string, ViewState>
  // GitHub keeps the viewed marks itself; for other forges Ukemi keeps them.
  viewsOnForge: boolean
  threads: vscode.CommentThread[]
  // Right-side threads shown on the file on disk too, while it matches the request's head.
  diskThreads: Map<string, vscode.CommentThread[]>
  // The head's content of each path with threads. A commit's files never change.
  headFiles: Map<string, Promise<Buffer | null>>
  notifiedHead: string | null
  isNotifying: boolean
  fetching: Promise<ReviewTarget> | null
  stopWatching: () => void
  // Reactions given or taken back since the threads were loaded, by comment.
  reactionEdits: Map<string, Reaction[]>
  // Counts the loads of the threads, so only the latest one shows.
  threadLoads: number
}

export interface DiffPlace {
  side: DiffSide
  path: string
}

export function newSession(
  model: RepoModel,
  target: ReviewTarget,
  review: LoadedReview,
  fields: Pick<Session, 'forgeKind' | 'api' | 'viewStates' | 'viewsOnForge' | 'stopWatching'>,
): Session {
  return {
    model,
    target,
    review,
    ...fields,
    threads: [],
    diskThreads: new Map(),
    headFiles: new Map(),
    notifiedHead: null,
    isNotifying: false,
    fetching: null,
    reactionEdits: new Map(),
    threadLoads: 0,
  }
}

// The file of a forge path, when it is inside the repository.
export function diskPath(root: string, path: string): string | null {
  const full = resolve(root, path)
  return isInside(root, full) ? full : null
}

// The forge path of a file on disk, when it is inside the repository.
export function repoPath(root: string, file: string): string | null {
  return relativeInside(root, file)?.split(sep).join('/') ?? null
}

// Ukemi's viewed marks are kept per request.
export function requestKey(model: RepoModel, target: ReviewTarget): string {
  return target.url || `${model.root}#${target.number}`
}

export function headAnchors(session: Session): ThreadAnchor[] {
  return anchorThreads(session.review.threads, session.review).filter(
    (anchor) => anchor.commitId === session.review.headCommitId && !anchor.thread.isOutdated,
  )
}

// A read that failed is tried again next time.
export function headFile(session: Session, path: string): Promise<Buffer | null> {
  let loading = session.headFiles.get(path)
  if (!loading) {
    loading = session.model.repo.fileContent(session.review.headCommitId, path).catch(() => {
      session.headFiles.delete(path)
      return null
    })
    session.headFiles.set(path, loading)
  }
  return loading
}

export async function matchesHead(session: Session, path: string): Promise<boolean> {
  const file = diskPath(session.model.root, path)
  if (!file) {
    return false
  }
  const [disk, head] = await Promise.all([
    readFile(file).catch(() => null),
    headFile(session, path),
  ])
  return disk !== null && head !== null && disk.equals(head)
}

// The request's file a document shows: a revision of its head or fork point, or the file on disk.
export function requestPathOf(session: Session, uri: vscode.Uri): string | null {
  const { model, review } = session
  const revision = revisionOf(uri)
  const path = revision
    ? revision.root === model.root &&
      (revision.commitId === review.headCommitId || revision.commitId === review.forkPointId)
      ? revision.path
      : null
    : uri.scheme === 'file'
      ? repoPath(model.root, uri.fsPath)
      : null
  return path ? (requestFileAt(review.files, path)?.path ?? null) : null
}

// Where a document is in the request's diff: a revision of its head or fork point, or a file
// on disk that still matches the head.
export async function placeOf(session: Session, uri: vscode.Uri): Promise<DiffPlace | null> {
  const { review, model } = session
  const revision = revisionOf(uri)
  if (revision) {
    if (revision.root !== model.root) {
      return null
    }
    if (revision.commitId === review.headCommitId) {
      return { side: 'right', path: revision.path }
    }
    return revision.commitId === review.forkPointId ? { side: 'left', path: revision.path } : null
  }
  const path = uri.scheme === 'file' ? repoPath(model.root, uri.fsPath) : null
  // Unsaved edits move the lines away from the head's.
  const isDirty = vscode.workspace.textDocuments.some(
    (document) => document.uri.toString() === uri.toString() && document.isDirty,
  )
  return path && !isDirty && (await matchesHead(session, path)) ? { side: 'right', path } : null
}
