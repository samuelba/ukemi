import { isAbsolute, join, relative, sep } from 'node:path'
import * as vscode from 'vscode'
import { discardFiles, fileTarget } from '../../app/commands/fileCommands'
import type { CommandEnv, Handler } from '../../app/commands/context'
import { parseContext } from '../../app/commands/context'
import { applyLineChanges, isLineChange } from '../../repo/lineChanges'
import type { RepoModel } from '../../repo/repoModel'
import { modelForFile } from '../conflictLens'
import { workingCopyOriginal } from '../scm'

const CHAT_ATTACH_COMMANDS = [
  'composer.addfilestocomposer',
  'workbench.action.chat.attachFile',
] as const

interface ChatResource {
  resourceUri: vscode.Uri
  contextValue?: string
  root?: string
}

function isScmResource(arg: unknown): arg is ChatResource {
  return (
    typeof arg === 'object' &&
    arg !== null &&
    'resourceUri' in arg &&
    (arg as { resourceUri?: unknown }).resourceUri instanceof vscode.Uri
  )
}

function pathInside(root: string, full: string): string | null {
  const rel = relative(root, full)
  if (rel === '' || rel.startsWith(`..${sep}`) || rel === '..' || isAbsolute(rel)) {
    return null
  }
  return full
}

async function attachFilesToChat(uris: readonly vscode.Uri[]): Promise<void> {
  const available = new Set(await vscode.commands.getCommands(false))
  const command = CHAT_ATTACH_COMMANDS.find((id) => available.has(id))
  if (!command) {
    void vscode.window.showWarningMessage(
      'Ukemi: this editor has no command to add a file to chat.',
    )
    return
  }
  for (const uri of uris) {
    await vscode.commands.executeCommand(command, uri)
  }
}

async function addToChat(env: CommandEnv, ...args: unknown[]): Promise<void> {
  const uris: vscode.Uri[] = []
  let removed = false
  for (const arg of args) {
    const resolved = await chatFile(env, arg)
    if (resolved === 'removed') {
      removed = true
    } else if (resolved) {
      uris.push(resolved)
    }
  }
  if (uris.length === 0) {
    if (removed) {
      void env.ui.warn('Ukemi: a deleted file is not on disk.')
    }
    return
  }
  await attachFilesToChat(uris)
}

async function chatFile(env: CommandEnv, arg: unknown): Promise<vscode.Uri | 'removed' | null> {
  if (isScmResource(arg)) {
    if (arg.contextValue === 'removed') {
      return 'removed'
    }
    if (arg.resourceUri.scheme !== 'file' || !arg.root) {
      return null
    }
    return pathInside(arg.root, arg.resourceUri.fsPath) ? arg.resourceUri : null
  }
  const target = await fileTarget(env, arg)
  if (!target) {
    return null
  }
  if (target.file.status === 'removed') {
    return 'removed'
  }
  const full = pathInside(target.model.root, join(target.model.root, target.file.path))
  return full ? vscode.Uri.file(full) : null
}

function editorTarget(
  env: CommandEnv,
  uri?: vscode.Uri,
): { model: RepoModel; path: string } | null {
  const fileUri = uri ?? vscode.window.activeTextEditor?.document.uri
  if (!fileUri || fileUri.scheme !== 'file') {
    return null
  }
  const model = env.registry.models
    .filter((m) => fileUri.fsPath.startsWith(m.root + sep))
    .sort((a, b) => b.root.length - a.root.length)[0]
  if (!model) {
    return null
  }
  return { model, path: relative(model.root, fileUri.fsPath).split(sep).join('/') }
}

function workingCopyContext(model: RepoModel, path?: string) {
  const commit = model.graph?.commits.find((c) => c.isWorkingCopy)
  return commit ? { repoId: model.root, commitId: commit.commitId, path } : null
}

function scmContext(env: CommandEnv, arg: unknown) {
  const ctx = parseContext(arg)
  const root =
    typeof (arg as { root?: unknown })?.root === 'string'
      ? (arg as { root: string }).root
      : ctx.repoId
  const model = root ? env.registry.modelFor(root) : null
  return model && ctx.path ? workingCopyContext(model, ctx.path) : null
}

// The selected paths by repository root.
function scmSelection(args: readonly unknown[]): Map<string, string[]> {
  const selection = new Map<string, string[]>()
  for (const arg of args) {
    const { root, path } = (arg ?? {}) as { root?: unknown; path?: unknown }
    if (typeof root !== 'string' || typeof path !== 'string') {
      continue
    }
    const paths = selection.get(root) ?? []
    if (!paths.includes(path)) {
      selection.set(root, [...paths, path])
    }
  }
  return selection
}

// Reverts one change of the quick diff, as the Git extension's Revert Change does: the file
// becomes the parent's text with every other change applied, and is saved.
async function revertChange(env: CommandEnv, args: readonly unknown[]): Promise<void> {
  const [uri, changes, index] = args
  if (
    !(uri instanceof vscode.Uri) ||
    !Array.isArray(changes) ||
    !changes.every(isLineChange) ||
    typeof index !== 'number' ||
    !changes[index]
  ) {
    return
  }
  const model = modelForFile(env.registry, uri.fsPath)
  const originalUri = model ? workingCopyOriginal(model, uri) : undefined
  if (!originalUri) {
    return
  }
  const [document, original] = await Promise.all([
    vscode.workspace.openTextDocument(uri),
    vscode.workspace.openTextDocument(originalUri),
  ])
  const eol = document.eol === vscode.EndOfLine.CRLF ? '\r\n' : '\n'
  const kept = changes.filter((_, i) => i !== index)
  const text = applyLineChanges(original.getText(), document.getText(), kept, eol)
  const edit = new vscode.WorkspaceEdit()
  const end = document.lineAt(document.lineCount - 1).range.end
  edit.replace(uri, new vscode.Range(new vscode.Position(0, 0), end), text)
  if (!(await vscode.workspace.applyEdit(edit))) {
    return
  }
  await document.save()
  const editor = vscode.window.visibleTextEditors.find(
    (candidate) => candidate.document.uri.toString() === uri.toString(),
  )
  if (editor) {
    const line = Math.max(0, changes[index].modifiedStartLineNumber - 1)
    editor.selections = [new vscode.Selection(line, 0, line, 0)]
  }
}

export function editorFileCommands(env: CommandEnv): Record<string, Handler> {
  return {
    'ukemi.file.addToChat': (...args: unknown[]) => addToChat(env, ...args),
    'ukemi.scm.openDiff': async (arg?: unknown) => {
      const ctx = scmContext(env, arg)
      if (ctx) {
        await vscode.commands.executeCommand('ukemi.file.openDiff', ctx)
      }
    },
    // VS Code passes the file, the quick diff's changes and the index of the one to revert.
    'ukemi.scm.revertChange': (...args: unknown[]) => revertChange(env, args),
    // VS Code passes every selected file.
    'ukemi.scm.discard': async (...args: unknown[]) => {
      for (const [root, paths] of scmSelection(args)) {
        const model = env.registry.modelFor(root)
        const ctx = model ? workingCopyContext(model) : null
        if (ctx) {
          await discardFiles(env, ctx, paths)
        }
      }
    },
    'ukemi.openFileDiff': async (uri?: unknown) => {
      const target = editorTarget(env, uri instanceof vscode.Uri ? uri : undefined)
      const ctx = target ? workingCopyContext(target.model, target.path) : null
      if (ctx) {
        await vscode.commands.executeCommand('ukemi.file.openDiff', ctx)
      }
    },
    'ukemi.showFileHistory': async (uri?: unknown) => {
      const target = editorTarget(env, uri instanceof vscode.Uri ? uri : undefined)
      if (!target) {
        void vscode.window.showInformationMessage('Ukemi: open a file of a jj repository first.')
        return
      }
      await vscode.commands.executeCommand('ukemi.file.history', {
        repoId: target.model.root,
        path: target.path,
      })
    },
    'ukemi.revertFile': async (uri?: unknown) => {
      const target = editorTarget(env, uri instanceof vscode.Uri ? uri : undefined)
      const ctx = target ? workingCopyContext(target.model, target.path) : null
      if (ctx) {
        await vscode.commands.executeCommand('ukemi.file.discard', ctx)
      }
    },
  }
}
