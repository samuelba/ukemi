import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { createFileOpener, DOUBLE_CLICK_MS } from '../../webview/src/graph/fileClicks'

const plain = { detail: 1, ctrlKey: false, metaKey: false }
const second = { ...plain, detail: 2 }
const ctrl = { ...plain, ctrlKey: true }
const file = { commitId: 'c1', path: 'a.txt', isConflicted: false }

const opened = (mode: string, path = 'a.txt') => ({ type: 'openFile', commitId: 'c1', path, mode })

describe('createFileOpener', () => {
  let posted: unknown[]
  let opener: ReturnType<typeof createFileOpener>

  beforeEach(() => {
    vi.useFakeTimers()
    posted = []
    opener = createFileOpener((message) => posted.push(message))
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  test('a click opens the diff once no second click came', () => {
    opener.click(file, plain)
    expect(posted).toEqual([])
    vi.advanceTimersByTime(DOUBLE_CLICK_MS)
    expect(posted).toEqual([opened('diff')])
  })

  test('a double click opens only the file', () => {
    opener.click(file, plain)
    opener.click(file, second)
    opener.doubleClick(file, second)
    vi.advanceTimersByTime(DOUBLE_CLICK_MS)
    expect(posted).toEqual([opened('file')])
  })

  test('a slow double click opens the diff once', () => {
    opener.click(file, plain)
    vi.advanceTimersByTime(DOUBLE_CLICK_MS)
    opener.click(file, second)
    opener.doubleClick(file, second)
    vi.advanceTimersByTime(DOUBLE_CLICK_MS)
    expect(posted).toEqual([opened('diff'), opened('file')])
  })

  test('a conflicted file opens as a file, once', () => {
    const conflicted = { ...file, isConflicted: true }
    opener.click(conflicted, plain)
    opener.click(conflicted, second)
    opener.doubleClick(conflicted, second)
    vi.advanceTimersByTime(DOUBLE_CLICK_MS)
    expect(posted).toEqual([opened('file')])
  })

  test('Ctrl+click and Cmd+click open the working copy file at once', () => {
    opener.click(file, ctrl)
    opener.click(file, { ...plain, metaKey: true })
    expect(posted).toEqual([opened('workingCopy'), opened('workingCopy')])
  })

  test('a double click with Ctrl opens the working copy file once', () => {
    opener.click(file, ctrl)
    opener.click(file, { ...ctrl, detail: 2 })
    opener.doubleClick(file, { ...ctrl, detail: 2 })
    vi.advanceTimersByTime(DOUBLE_CLICK_MS)
    expect(posted).toEqual([opened('workingCopy')])
  })

  test('a file opened meanwhile replaces the waiting click', () => {
    opener.click(file, plain)
    opener.open({ type: 'openFile', commitId: 'c1', path: 'b.txt', mode: 'diff' })
    vi.advanceTimersByTime(DOUBLE_CLICK_MS)
    expect(posted).toEqual([opened('diff', 'b.txt')])
  })
})
