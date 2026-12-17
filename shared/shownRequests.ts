import type { RequestBadge } from './protocol'
import { isOpenRequest } from './stack'

/**
 * The requests worth a badge: every open one, and a branch's newest merged one while it has no
 * open one. The trunk outlives its requests, so it shows open ones only. Closed ones never show.
 */
export function shownRequests(
  requests: readonly RequestBadge[],
  trunkName: string | null,
): RequestBadge[] {
  const openHeads = new Set(requests.filter(isOpenRequest).map((r) => r.headBranch))
  const newestMerged = new Map<string, number>()
  for (const { state, headBranch, number } of requests) {
    if (state === 'merged' && headBranch !== trunkName && !openHeads.has(headBranch)) {
      newestMerged.set(headBranch, Math.max(number, newestMerged.get(headBranch) ?? 0))
    }
  }
  return requests.filter(
    (request) =>
      isOpenRequest(request) ||
      (request.state === 'merged' && newestMerged.get(request.headBranch) === request.number),
  )
}
