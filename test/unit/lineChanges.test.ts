import { describe, expect, test } from 'vitest'
import { applyLineChanges, isLineChange, type LineChange } from '../../src/repo/lineChanges'

function change(
  originalStartLineNumber: number,
  originalEndLineNumber: number,
  modifiedStartLineNumber: number,
  modifiedEndLineNumber: number,
): LineChange {
  return {
    originalStartLineNumber,
    originalEndLineNumber,
    modifiedStartLineNumber,
    modifiedEndLineNumber,
  }
}

// original: a b c d e   modified: a B c d X e Y
const ORIGINAL = 'a\nb\nc\nd\ne\n'
const MODIFIED = 'a\nB\nc\nd\nX\ne\nY\n'
const REPLACE_B = change(2, 2, 2, 2)
const INSERT_X = change(4, 0, 5, 5)
const INSERT_Y = change(5, 0, 7, 7)
const CHANGES = [REPLACE_B, INSERT_X, INSERT_Y]

describe('applyLineChanges', () => {
  test('applying every change gives the modified text', () => {
    expect(applyLineChanges(ORIGINAL, MODIFIED, CHANGES, '\n')).toBe(MODIFIED)
  })

  test('applying no change gives the original text', () => {
    expect(applyLineChanges(ORIGINAL, MODIFIED, [], '\n')).toBe(ORIGINAL)
  })

  test('leaving out one change reverts only that change', () => {
    expect(applyLineChanges(ORIGINAL, MODIFIED, [REPLACE_B, INSERT_Y], '\n')).toBe(
      'a\nB\nc\nd\ne\nY\n',
    )
    expect(applyLineChanges(ORIGINAL, MODIFIED, [INSERT_X], '\n')).toBe('a\nb\nc\nd\nX\ne\n')
  })

  test('keeps a deletion', () => {
    expect(applyLineChanges('a\nb\nc\n', 'a\nc\n', [change(2, 2, 1, 0)], '\n')).toBe('a\nc\n')
  })

  test('handles a file without a final line break', () => {
    expect(applyLineChanges('a\nb', 'a\nb\nc', [change(2, 0, 3, 3)], '\n')).toBe('a\nb\nc')
    expect(applyLineChanges('a\nb', 'a\nb\nc', [], '\n')).toBe('a\nb')
  })

  test('writes the given line ending', () => {
    expect(applyLineChanges('a\r\nb\r\n', 'a\r\nB\r\n', [], '\r\n')).toBe('a\r\nb\r\n')
  })
})

describe('isLineChange', () => {
  test('accepts the shape VS Code passes and rejects others', () => {
    expect(isLineChange(change(1, 1, 1, 1))).toBe(true)
    expect(isLineChange({ originalStartLineNumber: 1 })).toBe(false)
    expect(isLineChange(null)).toBe(false)
  })
})
