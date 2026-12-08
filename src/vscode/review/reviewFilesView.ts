import { posix } from 'node:path'
import * as vscode from 'vscode'
import { FILE_STATUS_LETTER, type FileStatus } from '../../../shared/model'
import type { Handler } from '../../app/commands/context'
import {
  reviewFileNodes,
  type ReviewFileEntry,
  type ReviewFileNode,
  type ReviewFolderNode,
} from '../../app/review/reviewFileTree'
import { STATUS_COLOR } from '../scm'

export const REVIEW_FILES_VIEW = 'ukemi.reviewFiles'
const MODE_SETTING = 'reviewFilesView'
// Its own scheme, so the status letters show in this view and nowhere else.
const ITEM_SCHEME = 'ukemi-review-file'

const STATUS_TITLE: Record<FileStatus, string> = {
  added: 'Added',
  modified: 'Modified',
  removed: 'Deleted',
  renamed: 'Renamed',
  copied: 'Copied',
}

function isFileStatus(value: string): value is FileStatus {
  return value in FILE_STATUS_LETTER
}

// The query carries what the decorations show, so an item gets a new URI when that changes.
function itemUri(path: string, entry?: ReviewFileEntry): vscode.Uri {
  const query = entry
    ? new URLSearchParams({
        status: entry.file.status,
        threads: String(entry.threads.total),
        open: String(entry.threads.open),
      }).toString()
    : ''
  return vscode.Uri.from({ scheme: ITEM_SCHEME, path: `/${path}`, query })
}

function itemQuery(uri: vscode.Uri): URLSearchParams | null {
  return uri.scheme === ITEM_SCHEME ? new URLSearchParams(uri.query) : null
}

const statusDecorations: vscode.FileDecorationProvider = {
  provideFileDecoration(uri) {
    const status = itemQuery(uri)?.get('status') ?? ''
    if (!isFileStatus(status)) {
      return undefined
    }
    return new vscode.FileDecoration(
      FILE_STATUS_LETTER[status],
      STATUS_TITLE[status],
      new vscode.ThemeColor(STATUS_COLOR[status]),
    )
  },
}

function threadsTooltip(total: number, open: number): string {
  const threads = total === 1 ? '1 comment thread' : `${total} comment threads`
  return open === total ? threads : `${threads}, ${open} unresolved`
}

// A provider of its own, so VS Code shows its badge next to the status letter.
const threadDecorations: vscode.FileDecorationProvider = {
  provideFileDecoration(uri) {
    const query = itemQuery(uri)
    const total = Number(query?.get('threads') ?? 0)
    const open = Number(query?.get('open') ?? 0)
    return total > 0 ? new vscode.FileDecoration('💬', threadsTooltip(total, open)) : undefined
  },
}

export interface ReviewFiles {
  entries: ReviewFileEntry[]
}

export interface ReviewFilesSource {
  readonly onDidChangeFiles: vscode.Event<void>
  reviewFiles(): ReviewFiles | null
  setViewed(paths: readonly string[], isViewed: boolean): Promise<void>
}

function isTreeMode(): boolean {
  return vscode.workspace.getConfiguration('ukemi').get<string>(MODE_SETTING, 'tree') === 'tree'
}

function setMode(mode: 'list' | 'tree'): Thenable<void> {
  return vscode.workspace
    .getConfiguration('ukemi')
    .update(MODE_SETTING, mode, vscode.ConfigurationTarget.Global)
}

function fileDescription(entry: ReviewFileEntry, asTree: boolean): string {
  const folder = posix.dirname(entry.file.path)
  const parts = [
    ...(asTree || folder === '.' ? [] : [folder]),
    ...(entry.file.status === 'renamed' ? [`from ${entry.file.sourcePath}`] : []),
    ...(entry.state === 'changed' ? ['changed since viewed'] : []),
  ]
  return parts.join(' · ')
}

function checkbox(isViewed: boolean, tooltip: string): vscode.TreeItem['checkboxState'] {
  return {
    state: isViewed ? vscode.TreeItemCheckboxState.Checked : vscode.TreeItemCheckboxState.Unchecked,
    tooltip,
  }
}

// The files of the request under review, as a list or by folder, each with a checkbox to mark
// it viewed and a badge when it has comment threads.
export class ReviewFilesView implements vscode.TreeDataProvider<ReviewFileNode>, vscode.Disposable {
  private readonly change = new vscode.EventEmitter<undefined>()
  readonly onDidChangeTreeData = this.change.event
  private readonly tree: vscode.TreeView<ReviewFileNode>
  private readonly disposables: vscode.Disposable[]
  private asTree = isTreeMode()

  constructor(private readonly source: ReviewFilesSource) {
    this.tree = vscode.window.createTreeView(REVIEW_FILES_VIEW, {
      treeDataProvider: this,
      manageCheckboxStateManually: true,
    })
    this.disposables = [
      this.tree,
      this.change,
      vscode.window.registerFileDecorationProvider(statusDecorations),
      vscode.window.registerFileDecorationProvider(threadDecorations),
      source.onDidChangeFiles(() => this.refresh()),
      vscode.workspace.onDidChangeConfiguration((event) => {
        if (event.affectsConfiguration(`ukemi.${MODE_SETTING}`)) {
          this.asTree = isTreeMode()
          this.refresh()
        }
      }),
      this.tree.onDidChangeCheckboxState((event) => {
        for (const isViewed of [true, false]) {
          const wanted = isViewed
            ? vscode.TreeItemCheckboxState.Checked
            : vscode.TreeItemCheckboxState.Unchecked
          const marked = event.items
            .filter(([, state]) => state === wanted)
            .flatMap(([node]) => (node.kind === 'file' ? [node.entry.file.path] : []))
          if (marked.length > 0) {
            void source.setViewed([...new Set(marked)], isViewed)
          }
        }
      }),
    ]
    this.refresh()
  }

  commands(): Record<string, Handler> {
    return {
      'ukemi.review.viewAsTree': () => setMode('tree'),
      'ukemi.review.viewAsList': () => setMode('list'),
    }
  }

  private refresh(): void {
    const files = this.source.reviewFiles()
    const viewed = files?.entries.filter((entry) => entry.state === 'viewed').length ?? 0
    this.tree.description = files ? `${viewed}/${files.entries.length} viewed` : undefined
    this.tree.message = files ? undefined : 'Check out a pull or merge request to review it.'
    this.change.fire(undefined)
  }

  getChildren(node?: ReviewFileNode): ReviewFileNode[] {
    if (node) {
      return node.kind === 'folder' ? node.children : []
    }
    return reviewFileNodes(this.source.reviewFiles()?.entries ?? [], this.asTree)
  }

  getTreeItem(node: ReviewFileNode): vscode.TreeItem {
    return node.kind === 'folder' ? this.folderItem(node) : this.fileItem(node.entry)
  }

  private folderItem(folder: ReviewFolderNode): vscode.TreeItem {
    const item = new vscode.TreeItem(folder.name, vscode.TreeItemCollapsibleState.Expanded)
    const viewed = folder.entries.filter((entry) => entry.state === 'viewed').length
    item.id = `folder:${folder.path}`
    item.resourceUri = itemUri(folder.path)
    item.iconPath = vscode.ThemeIcon.Folder
    item.description = `${viewed}/${folder.entries.length}`
    item.contextValue = 'folder'
    return item
  }

  private fileItem(entry: ReviewFileEntry): vscode.TreeItem {
    const { file, state } = entry
    const item = new vscode.TreeItem(posix.basename(file.path))
    item.id = `file:${file.path}`
    item.description = fileDescription(entry, this.asTree)
    item.resourceUri = itemUri(file.path, entry)
    item.tooltip = `${STATUS_TITLE[file.status]}: ${file.path}`
    item.checkboxState = checkbox(
      state === 'viewed',
      state === 'viewed' ? 'Viewed: left out of Show Changes' : 'Mark as viewed',
    )
    item.contextValue = state
    item.command = {
      command: 'ukemi.review.openFile',
      title: 'Open Changes',
      arguments: [file.path],
    }
    return item
  }

  dispose(): void {
    this.disposables.forEach((disposable) => disposable.dispose())
  }
}
