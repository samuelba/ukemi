import { describe, expect, test } from 'vitest'
import { readSettings } from '../../src/app/settings'

const read = (values: Record<string, unknown>) =>
  readSettings({ get: <T>(key: string, fallback: T) => (values[key] as T) ?? fallback })

describe('the refPlacement setting', () => {
  test('puts the badges below the description by default', () => {
    expect(read({}).refPlacement).toBe('below')
  })

  test.each(['below', 'auto', 'inline'])('reads %s', (value) => {
    expect(read({ refPlacement: value }).refPlacement).toBe(value)
  })

  test('falls back to the default for an unknown value', () => {
    expect(read({ refPlacement: 'left' }).refPlacement).toBe('below')
  })
})
