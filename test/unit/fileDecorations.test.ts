import { describe, expect, test } from 'vitest'
import type { ChangedFile } from '../../shared/model'
import { changedKeys, fileMarks, type FileMark } from '../../src/repo/fileDecorations'

function file(path: string, status: ChangedFile['status'], isConflicted = false): ChangedFile {
  return { path, sourcePath: path, status, isConflicted }
}

const FILES = [
  file('src/a.ts', 'modified'),
  file('src/b.ts', 'added'),
  file('src/gone.ts', 'removed'),
  file('src/c.ts', 'modified', true),
]

describe('fileMarks', () => {
  test('marks conflicts and changes when Git does not mark the changes', () => {
    expect(fileMarks(FILES, true)).toEqual(
      new Map<string, FileMark>([
        ['src/a.ts', { kind: 'change', status: 'modified' }],
        ['src/b.ts', { kind: 'change', status: 'added' }],
        ['src/c.ts', { kind: 'conflict' }],
      ]),
    )
  })

  test('marks only conflicts when Git marks the changes', () => {
    expect(fileMarks(FILES, false)).toEqual(new Map([['src/c.ts', { kind: 'conflict' }]]))
  })
})

describe('changedKeys', () => {
  test('lists added, removed and changed marks only', () => {
    const before = new Map<string, FileMark>([
      ['same', { kind: 'conflict' }],
      ['gone', { kind: 'change', status: 'added' }],
      ['status', { kind: 'change', status: 'added' }],
      ['kind', { kind: 'change', status: 'modified' }],
    ])
    const after = new Map<string, FileMark>([
      ['same', { kind: 'conflict' }],
      ['status', { kind: 'change', status: 'modified' }],
      ['kind', { kind: 'conflict' }],
      ['new', { kind: 'change', status: 'added' }],
    ])
    expect(changedKeys(before, after).sort()).toEqual(['gone', 'kind', 'new', 'status'])
  })
})
