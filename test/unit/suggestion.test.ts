import { describe, expect, test } from 'vitest'
import {
  linesIn,
  rangeInFile,
  showSuggestions,
  suggestedRange,
  suggestionBlock,
  suggestionOf,
  withSuggestion,
} from '../../src/app/review/suggestion'

describe('suggestionOf', () => {
  test("reads the first suggestion's lines", () => {
    expect(suggestionOf('Try:\n```suggestion\na\nb\n```\n```suggestion\nc\n```')).toEqual({
      lines: ['a', 'b'],
      above: null,
      below: null,
    })
  })

  test("reads GitLab's line offsets, and a suggestion that removes the lines", () => {
    expect(suggestionOf('```suggestion:-2+1\n```')).toEqual({ lines: [], above: 2, below: 1 })
  })

  test('is null without a suggestion', () => {
    expect(suggestionOf('```ts\na\n```')).toBeNull()
  })
})

describe('suggestedRange', () => {
  const thread = { startLine: 4, line: 6 }

  test("replaces GitHub's commented lines", () => {
    expect(suggestedRange({ lines: [], above: null, below: null }, thread, 'github')).toEqual({
      start: 4,
      end: 6,
    })
  })

  test("replaces GitLab's commented line, or the lines its offsets name", () => {
    expect(suggestedRange({ lines: [], above: null, below: null }, thread, 'gitlab')).toEqual({
      start: 6,
      end: 6,
    })
    expect(suggestedRange({ lines: [], above: 2, below: 1 }, thread, 'gitlab')).toEqual({
      start: 4,
      end: 7,
    })
  })

  test('is null for a comment on the whole file or lines before the start', () => {
    expect(
      suggestedRange(
        { lines: [], above: null, below: null },
        { startLine: null, line: null },
        'github',
      ),
    ).toBeNull()
    expect(suggestedRange({ lines: [], above: 9, below: 0 }, thread, 'gitlab')).toBeNull()
  })
})

describe('linesIn', () => {
  test("gives the range's lines", () => {
    expect(linesIn(['a', 'b', 'c', 'd'], { start: 2, end: 3 })).toEqual(['b', 'c'])
  })

  test('is null when the range is past the end', () => {
    expect(linesIn(['a'], { start: 1, end: 2 })).toBeNull()
  })
})

describe('suggestionBlock', () => {
  test('wraps the lines in a suggestion fence for GitHub', () => {
    expect(suggestionBlock(['const a = 1', 'const b = 2'], 'github')).toBe(
      '```suggestion\nconst a = 1\nconst b = 2\n```\n',
    )
  })

  test('counts the lines above the last one for GitLab', () => {
    expect(suggestionBlock(['one', 'two', 'three'], 'gitlab')).toBe(
      '```suggestion:-2+0\none\ntwo\nthree\n```\n',
    )
  })

  test('uses the plain fence for one line on GitLab', () => {
    expect(suggestionBlock(['one'], 'gitlab')).toBe('```suggestion\none\n```\n')
  })

  test('uses a longer fence when the lines hold backticks', () => {
    expect(suggestionBlock(['```ts', 'x', '````'], 'github')).toBe(
      '`````suggestion\n```ts\nx\n````\n`````\n',
    )
  })
})

describe('withSuggestion', () => {
  test('is the block alone when nothing was typed', () => {
    expect(withSuggestion(' \n', '```suggestion\na\n```\n')).toBe('```suggestion\na\n```\n')
  })

  test('puts the block after the typed text', () => {
    expect(withSuggestion('Rename it:\n', '```suggestion\na\n```\n')).toBe(
      'Rename it:\n\n```suggestion\na\n```\n',
    )
  })
})

describe('showSuggestions', () => {
  test('shows a suggestion as added lines of a diff', () => {
    expect(showSuggestions('Try this:\n```suggestion\nconst a = 1\n```\nThanks')).toBe(
      'Try this:\n**Suggested change**\n```diff\n+const a = 1\n```\nThanks',
    )
  })

  test('reads GitLab line offsets and longer fences', () => {
    expect(showSuggestions('````suggestion:-1+0\n```\nx\n````')).toBe(
      '**Suggested change**\n````diff\n+```\n+x\n````',
    )
  })

  test('says so when a suggestion removes the lines', () => {
    expect(showSuggestions('```suggestion\n```')).toBe('**Suggested change:** remove the lines.')
  })

  test('runs an unclosed suggestion to the end', () => {
    expect(showSuggestions('```suggestion\na')).toBe('**Suggested change**\n```diff\n+a\n```')
  })

  test('leaves other code blocks alone', () => {
    const body = '```ts\nconst suggestion = 1\n```\n~~~\n```suggestion\n~~~'
    expect(showSuggestions(body)).toBe(body)
  })
})

describe('rangeInFile', () => {
  const head = ['a', 'b', 'c', 'd']

  test('keeps the range when the file still has the lines there', () => {
    expect(rangeInFile(head, head, { start: 2, end: 3 })).toEqual({ start: 2, end: 3 })
  })

  test('follows the lines when lines above them were added or removed', () => {
    expect(rangeInFile(['x', 'y', ...head], head, { start: 2, end: 3 })).toEqual({
      start: 4,
      end: 5,
    })
    expect(rangeInFile(['c', 'd'], head, { start: 3, end: 4 })).toEqual({ start: 1, end: 2 })
  })

  test('is null when the lines changed or show up twice elsewhere', () => {
    expect(rangeInFile(['a', 'B', 'c', 'd'], head, { start: 2, end: 3 })).toBeNull()
    expect(rangeInFile(['b', 'c', 'x', 'b', 'c'], head, { start: 2, end: 3 })).toBeNull()
    expect(rangeInFile(head, head, { start: 4, end: 5 })).toBeNull()
  })
})
