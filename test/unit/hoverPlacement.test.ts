import { describe, expect, test } from 'vitest'
import { placeCard } from '../../webview/src/graph/hoverPlacement'

const view = { width: 400, height: 600 }
const card = { width: 300, height: 200 }

describe('placeCard', () => {
  test('goes under the lines of the row', () => {
    expect(placeCard({ top: 100, bottom: 140, left: 50 }, card, view)).toEqual({
      top: 142,
      left: 50,
      maxHeight: 450,
    })
  })

  test('goes above when it only fits there', () => {
    expect(placeCard({ top: 500, bottom: 540, left: 50 }, card, view)).toMatchObject({
      top: 298,
      maxHeight: 490,
    })
  })

  test('takes the larger side and cuts the card when it fits on neither', () => {
    const tall = { width: 300, height: 900 }
    expect(placeCard({ top: 200, bottom: 240, left: 50 }, tall, view)).toMatchObject({
      top: 242,
      maxHeight: 350,
    })
    expect(placeCard({ top: 400, bottom: 440, left: 50 }, tall, view)).toMatchObject({
      top: 8,
      maxHeight: 390,
    })
  })

  test('stays inside the view sideways', () => {
    expect(placeCard({ top: 100, bottom: 140, left: 350 }, card, view).left).toBe(92)
    expect(placeCard({ top: 100, bottom: 140, left: 0 }, card, view).left).toBe(8)
  })
})
