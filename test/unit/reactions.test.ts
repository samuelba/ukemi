import { describe, expect, test } from 'vitest'
import { REACTION_EMOJI, reactionOfEmoji, toggledReactions } from '../../src/app/review/reactions'
import { REACTIONS } from '../../src/forge/types'

describe('reactionOfEmoji', () => {
  test('finds each reaction by its emoji', () => {
    for (const kind of REACTIONS) {
      expect(reactionOfEmoji(REACTION_EMOJI[kind])).toBe(kind)
    }
  })

  test('finds an emoji with or without its presentation selector', () => {
    expect(reactionOfEmoji('\u2764')).toBe('heart')
    expect(reactionOfEmoji('\u2764\uFE0F')).toBe('heart')
    expect(reactionOfEmoji('👍\uFE0F')).toBe('thumbsUp')
  })

  test('knows no other emoji', () => {
    expect(reactionOfEmoji('🦀')).toBeNull()
  })
})

describe('toggledReactions', () => {
  test('adds the first reaction of a kind', () => {
    expect(toggledReactions([], 'heart', true)).toEqual([{ kind: 'heart', count: 1, isMine: true }])
  })

  test("joins others' reactions, in the forge's order", () => {
    const before = [
      { kind: 'rocket' as const, count: 1, isMine: false },
      { kind: 'thumbsUp' as const, count: 2, isMine: false },
    ]

    expect(toggledReactions(before, 'thumbsUp', true)).toEqual([
      { kind: 'thumbsUp', count: 3, isMine: true },
      { kind: 'rocket', count: 1, isMine: false },
    ])
  })

  test('takes back a reaction, dropping a kind nobody has left', () => {
    const before = [
      { kind: 'eyes' as const, count: 1, isMine: true },
      { kind: 'laugh' as const, count: 2, isMine: true },
    ]

    expect(toggledReactions(before, 'eyes', false)).toEqual([
      { kind: 'laugh', count: 2, isMine: true },
    ])
    expect(toggledReactions(before, 'laugh', false)).toEqual([
      { kind: 'laugh', count: 1, isMine: false },
      { kind: 'eyes', count: 1, isMine: true },
    ])
  })

  test('changes nothing when the reaction is already as asked', () => {
    const before = [{ kind: 'hooray' as const, count: 1, isMine: true }]

    expect(toggledReactions(before, 'hooray', true)).toEqual(before)
    expect(toggledReactions(before, 'confused', false)).toEqual(before)
  })
})
