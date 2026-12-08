import { join } from 'node:path'
import * as vscode from 'vscode'
import type { FileStatus } from '../../shared/model'
import type { RepoRegistry } from '../app/registry'
import { changedKeys, fileMarks, type FileMark } from '../repo/fileDecorations'
import type { RepoModel } from '../repo/repoModel'
import { isGitExtensionActive, STATUS_COLOR } from './scm'

const SETTING = 'fileDecorations'
const WATCHED_SETTINGS = [`ukemi.${SETTING}`, 'git.enabled', 'git.decorations.enabled']

const STATUS_BADGE: Record<FileStatus, string> = {
  added: 'A',
  modified: 'M',
  removed: 'D',
  renamed: 'R',
  copied: 'C',
}

const STATUS_TOOLTIP: Record<FileStatus, string> = {
  added: 'Added (jj)',
  modified: 'Modified (jj)',
  removed: 'Deleted (jj)',
  renamed: 'Renamed (jj)',
  copied: 'Copied (jj)',
}

function isEnabled(): boolean {
  return vscode.workspace.getConfiguration('ukemi').get<boolean>(SETTING, true)
}

// Whether the Git extension already marks the changed files of this repository in the Explorer.
function gitDecorates(model: RepoModel): boolean {
  return (
    model.repo.isColocated &&
    isGitExtensionActive(model.root) &&
    vscode.workspace
      .getConfiguration('git', vscode.Uri.file(model.root))
      .get<boolean>('decorations.enabled', true)
  )
}

function decoration(mark: FileMark): vscode.FileDecoration {
  const result =
    mark.kind === 'conflict'
      ? new vscode.FileDecoration(
          '!',
          'Conflicted (jj)',
          new vscode.ThemeColor('gitDecoration.conflictingResourceForeground'),
        )
      : new vscode.FileDecoration(
          STATUS_BADGE[mark.status],
          STATUS_TOOLTIP[mark.status],
          new vscode.ThemeColor(STATUS_COLOR[mark.status]),
        )
  result.propagate = true
  return result
}

// Marks the conflicted files of each working copy in the Explorer, and its changed files when the
// Git extension does not: Git is off, the repository is not colocated, or Git decorations are off.
export class ExplorerDecorations implements vscode.FileDecorationProvider, vscode.Disposable {
  private readonly emitter = new vscode.EventEmitter<vscode.Uri[]>()
  private readonly disposables: vscode.Disposable[]
  // Keyed by the file URI's string form, which Uri normalizes the same way for lookups.
  private marks = new Map<string, FileMark>()

  readonly onDidChangeFileDecorations = this.emitter.event

  constructor(private readonly registry: RepoRegistry) {
    const refresh = () => this.refresh()
    this.disposables = [
      this.emitter,
      registry.onDidChange(refresh),
      vscode.extensions.onDidChange(refresh),
      vscode.workspace.onDidChangeConfiguration((event) => {
        if (WATCHED_SETTINGS.some((setting) => event.affectsConfiguration(setting))) {
          refresh()
        }
      }),
      vscode.window.registerFileDecorationProvider(this),
    ]
    this.refresh()
  }

  provideFileDecoration(uri: vscode.Uri): vscode.FileDecoration | undefined {
    const mark = uri.scheme === 'file' ? this.marks.get(uri.toString()) : undefined
    return mark ? decoration(mark) : undefined
  }

  private refresh(): void {
    const next = new Map<string, FileMark>()
    if (isEnabled()) {
      for (const model of this.registry.models) {
        const files = model.graph?.workingCopyFiles ?? []
        for (const [path, mark] of fileMarks(files, !gitDecorates(model))) {
          next.set(vscode.Uri.file(join(model.root, path)).toString(), mark)
        }
      }
    }
    const changed = changedKeys(this.marks, next)
    this.marks = next
    if (changed.length > 0) {
      this.emitter.fire(changed.map((key) => vscode.Uri.parse(key)))
    }
  }

  dispose(): void {
    this.disposables.forEach((item) => item.dispose())
  }
}
