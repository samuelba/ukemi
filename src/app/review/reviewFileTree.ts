import { buildFileTree, type FileTreeNode } from '../../../shared/fileTree'
import type { ChangedFile } from '../../../shared/model'
import type { ReviewThread } from '../../forge/types'
import type { ViewState } from './viewedFiles'

export interface ThreadCount {
  total: number
  open: number
}

export interface ReviewFileEntry {
  file: ChangedFile
  state: ViewState
  threads: ThreadCount
}

export const NO_THREADS: ThreadCount = { total: 0, open: 0 }

export function threadCounts(threads: readonly ReviewThread[]): Map<string, ThreadCount> {
  const counts = new Map<string, ThreadCount>()
  for (const thread of threads) {
    const count = counts.get(thread.path) ?? NO_THREADS
    counts.set(thread.path, {
      total: count.total + 1,
      open: count.open + (thread.isResolved ? 0 : 1),
    })
  }
  return counts
}

export interface ReviewFolderNode {
  kind: 'folder'
  name: string
  path: string
  children: ReviewFileNode[]
  // Every file below the folder, at any depth.
  entries: ReviewFileEntry[]
}

export interface ReviewFileLeaf {
  kind: 'file'
  entry: ReviewFileEntry
}

export type ReviewFileNode = ReviewFolderNode | ReviewFileLeaf

function toNode(node: FileTreeNode, entryOf: Map<string, ReviewFileEntry>): ReviewFileNode[] {
  if (node.kind === 'file') {
    const entry = entryOf.get(node.file.path)
    return entry ? [{ kind: 'file', entry }] : []
  }
  const children = node.children.flatMap((child) => toNode(child, entryOf))
  const entries = children.flatMap((child) =>
    child.kind === 'file' ? [child.entry] : child.entries,
  )
  return [{ kind: 'folder', name: node.name, path: node.path, children, entries }]
}

// The files sorted by path, flat or grouped by folder, with chains of single folders joined.
export function reviewFileNodes(
  entries: readonly ReviewFileEntry[],
  asTree: boolean,
): ReviewFileNode[] {
  const sorted = [...entries].sort((a, b) => a.file.path.localeCompare(b.file.path))
  if (!asTree) {
    return sorted.map((entry) => ({ kind: 'file', entry }))
  }
  const entryOf = new Map(sorted.map((entry) => [entry.file.path, entry]))
  return buildFileTree(sorted.map((entry) => entry.file)).flatMap((node) => toNode(node, entryOf))
}
