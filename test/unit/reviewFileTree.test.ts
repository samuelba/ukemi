import { describe, expect, test } from 'vitest'
import type { ChangedFile } from '../../shared/model'
import {
  reviewFileNodes,
  threadCounts,
  type ReviewFileEntry,
  type ReviewFileNode,
  type ReviewFolderNode,
} from '../../src/app/review/reviewFileTree'
import type { ViewState } from '../../src/app/review/viewedFiles'
import type { ReviewThread } from '../../src/forge/types'

function entry(path: string, state: ViewState = 'unviewed'): ReviewFileEntry {
  return {
    file: { path, status: 'modified' } as ChangedFile,
    state,
    threads: { total: 0, open: 0 },
  }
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

  test('collects the files below a folder', () => {
    const [src] = reviewFileNodes(entries, true) as ReviewFolderNode[]

    expect(src?.entries.map((e) => e.file.path)).toEqual([
      'src/deep/inner/x.ts',
      'src/a.ts',
      'src/b.ts',
    ])
  })
})

describe('threadCounts', () => {
  test('counts the threads of each file and the unresolved ones', () => {
    const thread = (path: string, isResolved: boolean) => ({ path, isResolved }) as ReviewThread

    expect([...threadCounts([thread('a', false), thread('a', true), thread('b', true)])]).toEqual([
      ['a', { total: 2, open: 1 }],
      ['b', { total: 1, open: 0 }],
    ])
  })
})
