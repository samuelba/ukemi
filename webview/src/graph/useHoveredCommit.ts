import { useEffect, useState } from 'react'

const OPEN_DELAY_MS = 500
// After a card closes, the next row within this time opens its card at once.
const WARM_MS = 300

// These have a tooltip or popover of their own.
const OWN_HOVER = '.actions, .request-hover'

// The change whose text lines the pointer is on. Its file list does not count.
function commitAt(target: EventTarget | null): string | null {
  if (!(target instanceof Element) || target.closest(OWN_HOVER)) {
    return null
  }
  const row = target.closest('.commit-head, .ref-row')?.closest<HTMLElement>('[data-commit-id]')
  return row?.dataset.commitId ?? null
}

// The change whose card shows, after the pointer has rested on its row.
export function useHoveredCommit(): string | null {
  const [shown, setShown] = useState<string | null>(null)

  useEffect(() => {
    let hovered: string | null = null
    let isOpen = false
    let closedAt = -Infinity
    let timer: number | undefined

    const open = (commitId: string) => {
      isOpen = true
      setShown(commitId)
    }
    const close = () => {
      window.clearTimeout(timer)
      if (isOpen) {
        isOpen = false
        setShown(null)
      }
    }
    const onPointerOver = (event: PointerEvent) => {
      const commitId = event.pointerType === 'touch' ? null : commitAt(event.target)
      if (commitId === hovered) {
        return
      }
      hovered = commitId
      const isWarm = isOpen || performance.now() - closedAt < WARM_MS
      if (commitId === null) {
        closedAt = isOpen ? performance.now() : closedAt
        close()
      } else if (isWarm) {
        window.clearTimeout(timer)
        open(commitId)
      } else {
        window.clearTimeout(timer)
        timer = window.setTimeout(() => open(commitId), OPEN_DELAY_MS)
      }
    }
    // Keeps `hovered`, so the card stays away until the pointer reaches another row.
    const dismiss = () => {
      closedAt = -Infinity
      close()
    }
    // The rows move under the pointer, which may rest on the same one again.
    const leave = () => {
      hovered = null
      dismiss()
    }

    const controller = new AbortController()
    const options = { capture: true, passive: true, signal: controller.signal }
    document.addEventListener('pointerover', onPointerOver, options)
    document.documentElement.addEventListener('pointerleave', leave, { signal: controller.signal })
    window.addEventListener('scroll', leave, options)
    window.addEventListener('blur', leave, { signal: controller.signal })
    for (const type of ['pointerdown', 'dragstart', 'contextmenu', 'keydown']) {
      window.addEventListener(type, dismiss, options)
    }
    return () => {
      controller.abort()
      window.clearTimeout(timer)
    }
  }, [])

  return shown
}
