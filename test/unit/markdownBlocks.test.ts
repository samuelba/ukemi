import { describe, expect, test } from 'vitest'
import { hardLineBreaks } from '../../src/app/review/markdownBlocks'

describe('hardLineBreaks', () => {
  test('breaks a paragraph where its lines break', () => {
    expect(hardLineBreaks('bla\nmnb\n\nabc\ndef')).toBe('bla  \nmnb  \n\nabc  \ndef  ')
  })

  test('reads Windows line ends as one break', () => {
    expect(hardLineBreaks('a\r\nb')).toBe('a  \nb  ')
  })

  test('leaves fenced code and lines that already break as they are', () => {
    expect(hardLineBreaks('a\\\nb  \n```\nx\ny\n```')).toBe('a\\\nb  \n```\nx\ny\n```')
  })
})
