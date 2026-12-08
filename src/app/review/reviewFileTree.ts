import { buildFileTree, type FileTreeNode } from '../../../shared/fileTree'
import type { ChangedFile } from '../../../shared/model'
import type { ViewState } from './viewedFiles'

export interface ReviewFileEntry {
  file: ChangedFile
  state: ViewState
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

export function isFolderViewed(folder: ReviewFolderNode): boolean {
  return folder.entries.every((entry) => entry.state === 'viewed')
}
