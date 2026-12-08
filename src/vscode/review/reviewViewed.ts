import type { CommandEnv } from '../../app/commands/context'
import type { LoadedReview, ReviewTarget } from '../../app/review/reviewSession'
import {
  forgeViewStates,
  localViewStates,
  type ViewedStore,
  type ViewState,
} from '../../app/review/viewedFiles'
import type { ForgeClient } from '../../forge/types'
import type { RepoModel } from '../../repo/repoModel'
import { errorMessage } from '../../util/logger'
import { mapLimited } from '../../util/mapLimited'
import { requestKey, type Session } from './session'

const VIEWED_WRITES_AT_ONCE = 4

export interface ViewedFailure {
  failed: readonly string[]
  error: unknown
}

// GitHub and GitLab with viewed marks keep them; Ukemi keeps them for the others.
export function keepsViewedOnForge(
  client: ForgeClient | null,
): client is ForgeClient & Required<Pick<ForgeClient, 'viewedFiles' | 'setFileViewed'>> {
  return !!client?.viewedFiles && !!client.setFileViewed
}

export async function loadViewStates(
  env: CommandEnv,
  viewed: ViewedStore,
  client: ForgeClient | null,
  model: RepoModel,
  target: ReviewTarget,
  review: LoadedReview,
): Promise<Map<string, ViewState>> {
  if (!keepsViewedOnForge(client)) {
    return localViewStates(review.files, review.hunks, viewed.marks(requestKey(model, target)))
  }
  try {
    return forgeViewStates(review.files, await client.viewedFiles(target.number))
  } catch (error: unknown) {
    void env.ui.warn(
      `Ukemi: could not load which files of #${target.number} you viewed: ${errorMessage(error)}`,
    )
    return forgeViewStates(review.files, new Map())
  }
}

// The paths whose marks could not be saved, with the first error.
export async function saveViewed(
  viewed: ViewedStore,
  client: ForgeClient | null,
  session: Session,
  paths: readonly string[],
  isViewed: boolean,
): Promise<ViewedFailure> {
  const { model, target, review } = session
  if (!session.viewsOnForge) {
    const changes = paths.map((path) => [
      path,
      isViewed ? (review.hunks.get(path)?.fingerprint ?? '') : null,
    ])
    return viewed.set(requestKey(model, target), Object.fromEntries(changes)).then(
      () => ({ failed: [], error: null }),
      (error: unknown) => ({ failed: paths, error }),
    )
  }
  const setFileViewed = client?.setFileViewed?.bind(client)
  if (!setFileViewed) {
    return { failed: paths, error: new Error('sign in to GitHub or GitLab first') }
  }
  const errors = await mapLimited(paths, VIEWED_WRITES_AT_ONCE, (path) =>
    setFileViewed(target.number, path, isViewed).then(
      () => null,
      (error: unknown) => ({ path, error }),
    ),
  )
  const failures = errors.filter((failure) => failure !== null)
  return { failed: failures.map((failure) => failure.path), error: failures[0]?.error }
}
