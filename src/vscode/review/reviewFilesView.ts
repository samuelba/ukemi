import { posix } from 'node:path'
import * as vscode from 'vscode'
import { FILE_STATUS_LETTER } from '../../../shared/model'
import type { Handler } from '../../app/commands/context'
import {
  isFolderViewed,
  reviewFileNodes,
  type ReviewFileEntry,
  type ReviewFileNode,
  type ReviewFolderNode,
} from '../../app/review/reviewFileTree'

export const REVIEW_FILES_VIEW = 'ukemi.reviewFiles'
const MODE_SETTING = 'reviewFilesView'

export interface ReviewFiles {
  root: string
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

function paths(node: ReviewFileNode): string[] {
  return node.kind === 'file'
    ? [node.entry.file.path]
    : node.entries.map((entry) => entry.file.path)
}

// The files of the request under review, as a list or by folder, each with a checkbox to mark
// it viewed. A folder's checkbox marks every file below it.
export class ReviewFilesView implements vscode.TreeDataProvider<ReviewFileNode>, vscode.Disposable {
  private readonly change = new vscode.EventEmitter<undefined>()
  readonly onDidChangeTreeData = this.change.event
  private readonly tree: vscode.TreeView<ReviewFileNode>
  private readonly disposables: vscode.Disposable[]
  private root = ''
  private asTree = isTreeMode()

  constructor(private readonly source: ReviewFilesSource) {
    this.tree = vscode.window.createTreeView(REVIEW_FILES_VIEW, {
      treeDataProvider: this,
      manageCheckboxStateManually: true,
    })
    this.disposables = [
      this.tree,
      this.change,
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
            .flatMap(([node]) => paths(node))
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
    const files = this.source.reviewFiles()
    this.root = files?.root ?? this.root
    return reviewFileNodes(files?.entries ?? [], this.asTree)
  }

  getTreeItem(node: ReviewFileNode): vscode.TreeItem {
    return node.kind === 'folder' ? this.folderItem(node) : this.fileItem(node.entry)
  }

  private folderItem(folder: ReviewFolderNode): vscode.TreeItem {
    const item = new vscode.TreeItem(folder.name, vscode.TreeItemCollapsibleState.Expanded)
    const viewed = folder.entries.filter((entry) => entry.state === 'viewed').length
    item.id = `folder:${folder.path}`
    item.resourceUri = vscode.Uri.joinPath(vscode.Uri.file(this.root), folder.path)
    item.iconPath = vscode.ThemeIcon.Folder
    item.description = `${viewed}/${folder.entries.length}`
    item.checkboxState = checkbox(
      isFolderViewed(folder),
      isFolderViewed(folder) ? 'Mark every file as not viewed' : 'Mark every file as viewed',
    )
    item.contextValue = 'folder'
    return item
  }

  private fileItem(entry: ReviewFileEntry): vscode.TreeItem {
    const { file, state } = entry
    const item = new vscode.TreeItem(posix.basename(file.path))
    item.id = `file:${file.path}`
    item.description = fileDescription(entry, this.asTree)
    item.resourceUri = vscode.Uri.joinPath(vscode.Uri.file(this.root), file.path)
    item.tooltip = `${FILE_STATUS_LETTER[file.status]} ${file.path}`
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
