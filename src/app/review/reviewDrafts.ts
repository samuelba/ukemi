import type { DiffSide, NewReviewThread, PendingReviewApi, ReviewVerdict } from '../../forge/types'
import { errorMessage } from '../../util/logger'
import type { CommandEnv } from '../commands/context'
import { confirm } from '../ui'
import { commentingLines, diffRange, type FileHunks } from './diffHunks'
import type { LoadedReview } from './reviewSession'

type ReviewDiff = Pick<LoadedReview, 'hunks'>

// The head shows a file at its path, the fork point at its path before a rename.
function diffFileOn(review: ReviewDiff, side: DiffSide, path: string): [string, FileHunks] | null {
  if (side === 'right') {
    const file = review.hunks.get(path)
    return file ? [path, file] : null
  }
  for (const [newPath, file] of review.hunks) {
    if (file.oldPath === path) {
      return [newPath, file]
    }
  }
  return null
}

// The 1-based line spans of a file that take comments: the forges only place them in the diff.
export function commentRanges(
  review: ReviewDiff,
  side: DiffSide,
  path: string,
): Array<[number, number]> {
  return commentingLines(diffFileOn(review, side, path)?.[1], side)
}

// A new thread on 1-based lines of a side's file, when they lie in one hunk.
export function newThreadAt(
  review: ReviewDiff,
  side: DiffSide,
  path: string,
  lines: { start: number; end: number },
  body: string,
): NewReviewThread | null {
  const found = diffFileOn(review, side, path)
  if (!found) {
    return null
  }
  const [newPath, file] = found
  const range = diffRange(
    file,
    side,
    Math.min(lines.start, lines.end),
    Math.max(lines.start, lines.end),
  )
  return range ? { path: newPath, oldPath: file.oldPath, side, ...range, body } : null
}

const COPY_TEXT = 'Copy Comment'

export function pendingLabel(count: number): string {
  return count === 1 ? '1 pending comment' : `${count} pending comments`
}

const VERDICTS: Record<ReviewVerdict, { label: string; detail: string }> = {
  comment: { label: '$(comment) Comment', detail: 'Feedback without approving' },
  approve: { label: '$(check) Approve', detail: 'Approve the changes' },
  requestChanges: {
    label: '$(request-changes) Request Changes',
    detail: 'Feedback that must be addressed before merging',
  },
}

// Shows a forge call's progress, and its failure. False when it failed.
// With `text`, the failure offers to copy what the user wrote, so it is not lost.
export async function forgeAction(
  env: CommandEnv,
  title: string,
  task: () => Promise<void>,
  text?: string,
): Promise<boolean> {
  try {
    await env.ui.progress(title, task)
    return true
  } catch (error: unknown) {
    const message = `Ukemi: ${title} failed: ${errorMessage(error)}`
    if (text === undefined) {
      void env.ui.error(message)
    } else if ((await env.ui.error(message, COPY_TEXT)) === COPY_TEXT) {
      await env.ui.copy(text)
    }
    return false
  }
}

// Asks for the verdict and an optional summary. False when the user stops or the forge refuses.
export async function submitReview(
  env: CommandEnv,
  api: PendingReviewApi,
  number: number,
  drafts: number,
): Promise<boolean> {
  const picked = await env.ui.pick(
    api.verdicts.map((verdict) => ({ ...VERDICTS[verdict], verdict })),
    {
      title: `Submit the review of #${number}`,
      placeholder: drafts > 0 ? `With ${pendingLabel(drafts)}` : 'No pending comments',
    },
  )
  if (!picked) {
    return false
  }
  const body = await env.ui.input({
    title: `Submit the review of #${number}`,
    prompt: 'A summary of the review, in Markdown. Optional.',
  })
  if (body === undefined) {
    return false
  }
  const submitted = await forgeAction(env, `Submit the review of #${number}`, () =>
    api.submit(picked.verdict, body),
  )
  if (submitted) {
    void env.ui.info(`Ukemi: submitted the review of #${number}.`)
  }
  return submitted
}

function discardDrafts(env: CommandEnv, api: PendingReviewApi, number: number): Promise<boolean> {
  return forgeAction(env, `Discard the review of #${number}`, () => api.discard())
}

export async function discardReview(
  env: CommandEnv,
  api: PendingReviewApi,
  number: number,
  drafts: number,
): Promise<boolean> {
  const agreed = await confirm(
    env.ui,
    `Discard the review of #${number}?`,
    'Discard',
    `Its ${pendingLabel(drafts)} are deleted on the forge.`,
  )
  return agreed && discardDrafts(env, api, number)
}

const SUBMIT = 'Submit Review…'
const DISCARD = 'Discard Drafts'
const KEEP = 'Keep as Drafts'

// Before a review ends: its drafts are submitted, discarded or kept on the forge. False keeps
// the review going.
export async function settleDrafts(
  env: CommandEnv,
  api: PendingReviewApi,
  number: number,
  drafts: number,
): Promise<boolean> {
  if (drafts === 0) {
    return true
  }
  const choice = await env.ui.ask(
    'warning',
    `#${number} has ${pendingLabel(drafts)}.`,
    { detail: 'Only you see them until the review is submitted. Drafts kept stay on the forge.' },
    SUBMIT,
    DISCARD,
    KEEP,
  )
  switch (choice) {
    case SUBMIT:
      return submitReview(env, api, number, drafts)
    case DISCARD:
      return discardDrafts(env, api, number)
    case KEEP:
      return true
    default:
      return false
  }
}
