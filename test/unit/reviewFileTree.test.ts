import { describe, expect, test } from 'vitest'
import type { ChangedFile } from '../../shared/model'
import {
  isFolderViewed,
  reviewFileNodes,
  type ReviewFileEntry,
  type ReviewFileNode,
  type ReviewFolderNode,
} from '../../src/app/review/reviewFileTree'
import type { ViewState } from '../../src/app/review/viewedFiles'

function entry(path: string, state: ViewState = 'unviewed'): ReviewFileEntry {
  return { file: { path, status: 'modified' } as ChangedFile, state }
}

function shape(nodes: ReviewFileNode[]): unknown[] {
  return nodes.map((node) =>
    node.kind === 'file' ? node.entry.file.path : { [node.name]: shape(node.children) },
  )
}

describe('reviewFileNodes', () => {
  const entries = [
    entry('src/b.ts', 'viewed'),
    entry('README.md'),
    entry('src/deep/inner/x.ts', 'viewed'),
    entry('src/a.ts', 'viewed'),
  ]

  test('lists the files sorted by path', () => {
    expect(shape(reviewFileNodes(entries, false))).toEqual([
      'README.md',
      'src/a.ts',
      'src/b.ts',
      'src/deep/inner/x.ts',
    ])
  })

  test('groups the files by folder and joins a chain of single folders', () => {
    expect(shape(reviewFileNodes(entries, true))).toEqual([
      { src: [{ 'deep/inner': ['src/deep/inner/x.ts'] }, 'src/a.ts', 'src/b.ts'] },
      'README.md',
    ])
  })

  test('counts a folder viewed when every file below it is', () => {
    const [src] = reviewFileNodes(entries, true) as ReviewFolderNode[]

    expect(src?.entries.map((e) => e.file.path)).toEqual([
      'src/deep/inner/x.ts',
      'src/a.ts',
      'src/b.ts',
    ])
    expect(src && isFolderViewed(src)).toBe(true)
    const mixed = reviewFileNodes([entry('lib/a.ts', 'viewed'), entry('lib/b.ts', 'changed')], true)
    expect(isFolderViewed(mixed[0] as ReviewFolderNode)).toBe(false)
  })
})
