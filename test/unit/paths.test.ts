import { join } from 'node:path'
import { describe, expect, test } from 'vitest'
import { isInside, relativeInside } from '../../src/util/paths'

describe('relativeInside', () => {
  const root = join('/repo')

  test('gives the path of a file inside the folder', () => {
    expect(relativeInside(root, join(root, 'src', 'a.ts'))).toBe(join('src', 'a.ts'))
    expect(relativeInside(root, join(root, '..foo'))).toBe('..foo')
  })

  test('leaves out the folder itself and anything outside it', () => {
    expect(relativeInside(root, root)).toBeNull()
    expect(relativeInside(root, join('/other', 'a.ts'))).toBeNull()
    expect(relativeInside(root, join('/repo-2', 'a.ts'))).toBeNull()
    expect(isInside(root, join('/'))).toBe(false)
  })
})
