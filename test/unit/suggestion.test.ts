import { describe, expect, test } from 'vitest'
import { showSuggestions, suggestionBlock, withSuggestion } from '../../src/app/review/suggestion'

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
