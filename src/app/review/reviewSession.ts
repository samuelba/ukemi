import { z } from 'zod'
import type { ChangedFile, Commit } from '../../../shared/model'
import type { ForgeClient, ReviewThread } from '../../forge/types'
import type { JjRepo } from '../../jj/repo'
import { bookmarkRevision } from '../../jj/revsets'
import { errorMessage } from '../../util/logger'
import { parseGitDiff, type FileHunks } from './diffHunks'

// The change the working copy was on before a checkout. An empty change without a description
// is gone once jj moves away from it, so its parents are kept to start a new one there.
const previousChangeSchema = z.object({
  changeId: z.string().min(1),
  parentIds: z.array(z.string().min(1)),
})

export const reviewTargetSchema = z.object({
  number: z.number().int().positive(),
  title: z.string(),
  url: z.string(),
  // The reviewed head commit, as fetched.
  headSha: z.string().min(1),
  headBranch: z.string().min(1),
  baseBranch: z.string().min(1),
  // The remote the head was fetched from, and the one the request merges into.
  headRemote: z.string().min(1),
  baseRemote: z.string().min(1),
  previous: previousChangeSchema.nullable(),
  // The change the checkout started on the head, which follows the head while it has no edits.
  reviewChangeId: z.string().min(1).nullable(),
})

export type PreviousChange = z.infer<typeof previousChangeSchema>
export type ReviewTarget = z.infer<typeof reviewTargetSchema>

export interface LoadedReview {
  headCommitId: string
  // Where the request's branch left its base: the forges diff and comment against it.
  forkPointId: string
  files: ChangedFile[]
  // The hunks of each changed file, by its path at the head. Comments go on their lines.
  hunks: Map<string, FileHunks>
  // Why the diff could not be read: the review then takes no new comments.
  diffError: string | null
  threads: ReviewThread[]
  threadsError: string | null
  // The forge has more threads or comments than were read.
  threadsTruncated: boolean
}

export interface ThreadAnchor {
  thread: ReviewThread
  commitId: string
  path: string
  // 0-based and inclusive.
  startLine: number
  endLine: number
}

export function previousChange(commit: Commit): PreviousChange {
  return { changeId: commit.changeId, parentIds: commit.parents }
}

async function onlyCommit(repo: JjRepo, revision: string, what: string): Promise<string> {
  const [commitId] = await repo.commitIds(`present(${revision})`)
  if (!commitId) {
    throw new Error(`${what} is not in the repository; fetch and try again`)
  }
  return commitId
}

export async function loadReview(
  repo: JjRepo,
  client: ForgeClient | null,
  target: ReviewTarget,
): Promise<LoadedReview> {
  const [headCommitId, baseCommitId] = await Promise.all([
    onlyCommit(repo, target.headSha, 'The request head'),
    onlyCommit(repo, bookmarkRevision(target.baseBranch, target.baseRemote), 'The target branch'),
  ])
  const [forkPointId] = await repo.commitIds(`fork_point(${headCommitId} | ${baseCommitId})`)
  if (!forkPointId) {
    throw new Error('the request has no history in common with its target branch')
  }
  const [files, diff, threads] = await Promise.all([
    repo.diffFiles(forkPointId, headCommitId),
    repo.diffGitRange(forkPointId, headCommitId).then(
      (text) => ({ hunks: parseGitDiff(text), diffError: null }),
      (error: unknown) => ({ hunks: new Map<string, FileHunks>(), diffError: errorMessage(error) }),
    ),
    loadReviewThreads(client, target.number, headCommitId),
  ])
  return { headCommitId, forkPointId, files, ...diff, ...threads }
}

// Threads the forge places against another head than the reviewed one count as outdated.
export async function loadReviewThreads(
  client: ForgeClient | null,
  number: number,
  headCommitId: string,
): Promise<Pick<LoadedReview, 'threads' | 'threadsError' | 'threadsTruncated'>> {
  if (!client?.reviewThreads) {
    return { threads: [], threadsError: null, threadsTruncated: false }
  }
  try {
    const loaded = await client.reviewThreads(number)
    const isOtherHead = loaded.headSha !== null && loaded.headSha !== headCommitId
    return {
      threads: isOtherHead
        ? loaded.threads.map((thread) => ({ ...thread, isOutdated: true }))
        : loaded.threads,
      threadsError: null,
      threadsTruncated: loaded.isTruncated,
    }
  } catch (error: unknown) {
    return { threads: [], threadsError: errorMessage(error), threadsTruncated: false }
  }
}

function sourcePath(files: readonly ChangedFile[], path: string): string {
  return files.find((file) => file.path === path)?.sourcePath ?? path
}

// Where each thread shows: a left-side thread on the fork point's file, a right-side one on the
// head's. An outdated thread keeps the lines of the head it was written on.
export function anchorThreads(
  threads: readonly ReviewThread[],
  review: Pick<LoadedReview, 'headCommitId' | 'forkPointId' | 'files'>,
): ThreadAnchor[] {
  return threads.map((thread) => {
    const isLeft = thread.side === 'left'
    const endLine = thread.line === null ? 0 : Math.max(0, thread.line - 1)
    const first = thread.startLine === null ? endLine : Math.max(0, thread.startLine - 1)
    return {
      thread,
      commitId: isLeft ? review.forkPointId : review.headCommitId,
      path: isLeft ? (thread.oldPath ?? sourcePath(review.files, thread.path)) : thread.path,
      startLine: Math.min(first, endLine),
      endLine,
    }
  })
}

// The commits of the request, newest first.
export function requestCommits(repo: JjRepo, review: LoadedReview): Promise<Commit[]> {
  return repo.log(`${review.forkPointId}..${review.headCommitId}`)
}

export function draftCount(threads: readonly ReviewThread[]): number {
  return threads.reduce(
    (count, thread) => count + thread.comments.filter((comment) => comment.isDraft).length,
    0,
  )
}

// A thread of drafts only is not on the forge until the review is submitted.
export function isDraftThread(thread: ReviewThread): boolean {
  return thread.comments.length > 0 && thread.comments.every((comment) => comment.isDraft)
}

export function withoutDrafts(threads: readonly ReviewThread[]): ReviewThread[] {
  return threads
    .map((thread) => ({
      ...thread,
      comments: thread.comments.filter((comment) => !comment.isDraft),
    }))
    .filter((thread) => thread.comments.length > 0)
}
