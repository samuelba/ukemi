import type { CommitView } from '../../../shared/protocol'
import { isOpenRequest } from '../../../shared/stack'

// What the `when` clauses of a change's context menu read.
export function commitMenuContext(
  commit: CommitView,
  repo: { repoId: string; hasRemotes: boolean; hasForge: boolean },
): Record<string, unknown> {
  return {
    webviewSection: 'ukemi.commit',
    repoId: repo.repoId,
    commitId: commit.commitId,
    isWorkingCopy: commit.isWorkingCopy,
    isImmutable: commit.isImmutable,
    isEmpty: commit.isEmpty,
    hasConflict: commit.hasConflict,
    isTrunk: commit.isTrunk,
    hasRemotes: repo.hasRemotes,
    hasForge: repo.hasForge,
    hasOpenRequest: commit.requests.some(isOpenRequest),
  }
}
