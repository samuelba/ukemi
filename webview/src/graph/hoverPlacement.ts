const VIEW_MARGIN = 8
const ROW_GAP = 2

interface Anchor {
  top: number
  bottom: number
  left: number
}

interface Size {
  width: number
  height: number
}

export interface CardPlace {
  top: number
  left: number
  maxHeight: number
}

// Under the row when the card fits there or has more room there, otherwise above it.
export function placeCard(row: Anchor, card: Size, view: Size): CardPlace {
  const below = view.height - row.bottom - ROW_GAP - VIEW_MARGIN
  const above = row.top - ROW_GAP - VIEW_MARGIN
  const isBelow = card.height <= below || below >= above
  const maxLeft = view.width - card.width - VIEW_MARGIN
  return {
    top: isBelow ? row.bottom + ROW_GAP : row.top - ROW_GAP - Math.min(card.height, above),
    left: Math.max(VIEW_MARGIN, Math.min(row.left, maxLeft)),
    maxHeight: isBelow ? below : above,
  }
}
