import { describe, expect, test } from 'vitest'
import { shortcodeAt, SHORTCODES, showEmoji } from '../../src/app/review/emoji'

describe('SHORTCODES', () => {
  test('has names as the forges write them, each with an emoji', () => {
    for (const [name, emoji] of Object.entries(SHORTCODES)) {
      expect(name).toMatch(/^[a-z0-9_+-]+$/)
      expect(emoji.length).toBeGreaterThan(0)
    }
  })

  test('knows the aliases of the common ones', () => {
    expect(SHORTCODES['+1']).toBe(SHORTCODES.thumbsup)
    expect(SHORTCODES['-1']).toBe(SHORTCODES.thumbsdown)
    expect(SHORTCODES.tada).toBe('🎉')
  })
})

describe('showEmoji', () => {
  test('shows the known shortcodes as emoji', () => {
    expect(showEmoji('Nice :+1: and :tada:!')).toBe('Nice 👍 and 🎉!')
  })

  test('leaves unknown shortcodes and times alone', () => {
    expect(showEmoji('At 10:30:00 :not_an_emoji:')).toBe('At 10:30:00 :not_an_emoji:')
  })

  test('leaves code alone', () => {
    const body = 'Use `:tada:` here :tada:\n```\n:fire:\n```\n:fire:'

    expect(showEmoji(body)).toBe('Use `:tada:` here 🎉\n```\n:fire:\n```\n🔥')
  })
})

describe('shortcodeAt', () => {
  test('finds the shortcode being typed', () => {
    expect(shortcodeAt('Looks good :ta')).toEqual({ start: 11, typed: ':ta' })
    expect(shortcodeAt(':')).toEqual({ start: 0, typed: ':' })
    expect(shortcodeAt('(:+')).toEqual({ start: 1, typed: ':+' })
  })

  test('ignores a colon that ends a word or a finished shortcode', () => {
    expect(shortcodeAt('Note:')).toBeNull()
    expect(shortcodeAt('https:')).toBeNull()
    expect(shortcodeAt('a :b c')).toBeNull()
    expect(shortcodeAt(':tada:')).toBeNull()
  })
})
