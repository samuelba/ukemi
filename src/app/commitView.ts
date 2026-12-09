import type { Commit } from '../../shared/model'
import type { CommitView } from '../../shared/protocol'

// A commit as a view outside the graph, for opening its diff or files.
export function commitView(commit: Commit): CommitView {
  return {
    ...commit,
    row: {
      id: commit.commitId,
      column: 0,
      width: 1,
      incoming: [],
      outgoing: [],
      passThrough: [],
    },
    edges: [],
    isTrunk: false,
    isBehindTrunk: false,
    requests: [],
  }
}
