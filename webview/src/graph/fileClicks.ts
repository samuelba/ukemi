import type { WebviewMessage } from '../../../shared/protocol'

// How long a click waits for a second one, so a double click does not open the diff first.
export const DOUBLE_CLICK_MS = 350

export type OpenFileMessage = Extract<WebviewMessage, { type: 'openFile' }>

export interface ClickedFile {
  commitId: string
  path: string
  isConflicted: boolean
}

interface Click {
  detail: number
  ctrlKey: boolean
  metaKey: boolean
}

const isWorkingCopyClick = (click: Click) => click.ctrlKey || click.metaKey

// Opens files for the rows of a file list. Only the latest pick opens, so a click that still waits
// is dropped when another file opens.
export function createFileOpener(post: (message: OpenFileMessage) => void) {
  let waiting: ReturnType<typeof setTimeout> | undefined

  const open = (message: OpenFileMessage) => {
    clearTimeout(waiting)
    post(message)
  }
  const message = (
    { commitId, path }: ClickedFile,
    mode: OpenFileMessage['mode'],
  ): OpenFileMessage => ({ type: 'openFile', commitId, path, mode })

  return {
    open,
    click(file: ClickedFile, click: Click) {
      if (click.detail > 1) {
        return
      }
      if (isWorkingCopyClick(click)) {
        open(message(file, 'workingCopy'))
        return
      }
      clearTimeout(waiting)
      waiting = setTimeout(
        () => post(message(file, file.isConflicted ? 'file' : 'diff')),
        DOUBLE_CLICK_MS,
      )
    },
    doubleClick(file: ClickedFile, click: Click) {
      if (!isWorkingCopyClick(click)) {
        open(message(file, 'file'))
      }
    },
  }
}
