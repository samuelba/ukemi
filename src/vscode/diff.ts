import { basename, join } from 'node:path'
import * as vscode from 'vscode'
import { z } from 'zod'
import type { ChangedFile, EvolutionEntry } from '../../shared/model'
import type { CommitView } from '../../shared/protocol'
import type { RepoRegistry } from '../app/registry'
import {
  changeLabel,
  commitDiffEntries,
  commitDiffTitle,
  fileAtRevision,
  fileDiffSides,
  interdiffText,
  rangeDiffEntries,
  revisionBytes,
  versionDiffEntries,
  versionDiffTitle,
  type DiffEntry,
  type FileSide,
} from '../app/revisionContent'
import type { RepoModel } from '../repo/repoModel'

export const DIFF_SCHEME = 'ukemi'
export const INTERDIFF_SCHEME = 'ukemi-interdiff'

interface DiffQuery {
  root: string
  commitId: string
  path: string
}

export function revisionUri(root: string, commitId: string, path: string): vscode.Uri {
  const query: DiffQuery = { root, commitId, path }
  return vscode.Uri.file(join(root, path)).with({
    scheme: DIFF_SCHEME,
    query: JSON.stringify(query),
  })
}

function sideUri(root: string, side: FileSide): vscode.Uri {
  return side.kind === 'disk'
    ? vscode.Uri.file(join(root, side.path))
    : revisionUri(root, side.commitId, side.path)
}

const diffQuerySchema = z.object({ root: z.string(), commitId: z.string(), path: z.string() })

// The commit and path a revision document shows.
export function revisionOf(uri: vscode.Uri): DiffQuery | null {
  return uri.scheme === DIFF_SCHEME ? parseQuery(uri) : null
}

function parseQuery(uri: vscode.Uri): DiffQuery | null {
  try {
    const result = diffQuerySchema.safeParse(JSON.parse(uri.query))
    return result.success ? result.data : null
  } catch {
    return null
  }
}

// The bytes, unlike a text provider, let VS Code open an image or a binary file at a revision.
export class RevisionFileSystem implements vscode.FileSystemProvider {
  private static readonly CACHE_SIZE = 16
  // A revision's content never changes, and VS Code reads its size before its bytes.
  private readonly cache = new Map<string, Promise<Uint8Array>>()
  private readonly changed = new vscode.EventEmitter<vscode.FileChangeEvent[]>()
  readonly onDidChangeFile = this.changed.event

  constructor(private readonly registry: RepoRegistry) {}

  async stat(uri: vscode.Uri): Promise<vscode.FileStat> {
    const data = await this.bytes(uri)
    return { type: vscode.FileType.File, ctime: 0, mtime: 0, size: data.byteLength }
  }

  readFile(uri: vscode.Uri): Promise<Uint8Array> {
    return this.bytes(uri)
  }

  private bytes(uri: vscode.Uri): Promise<Uint8Array> {
    const query = parseQuery(uri)
    const model = query ? this.registry.modelFor(query.root) : null
    if (!query || !model) {
      return Promise.reject(vscode.FileSystemError.FileNotFound(uri))
    }
    const key = `${query.root}\0${query.commitId}\0${query.path}`
    const cached = this.cache.get(key)
    if (cached) {
      this.cache.delete(key)
      this.cache.set(key, cached)
      return cached
    }
    const loading = revisionBytes(model, query.commitId, query.path)
    this.cache.set(key, loading)
    for (const oldest of this.cache.keys()) {
      if (this.cache.size <= RevisionFileSystem.CACHE_SIZE) {
        break
      }
      this.cache.delete(oldest)
    }
    return loading
  }

  watch(): vscode.Disposable {
    return new vscode.Disposable(() => undefined)
  }

  readDirectory(): never {
    throw vscode.FileSystemError.NoPermissions()
  }

  createDirectory(): never {
    throw vscode.FileSystemError.NoPermissions()
  }

  writeFile(): never {
    throw vscode.FileSystemError.NoPermissions()
  }

  delete(): never {
    throw vscode.FileSystemError.NoPermissions()
  }

  rename(): never {
    throw vscode.FileSystemError.NoPermissions()
  }

  dispose(): void {
    this.changed.dispose()
  }
}

function changesResources(root: string, entries: readonly DiffEntry[]) {
  return entries.map((entry) => [
    vscode.Uri.file(join(root, entry.path)),
    entry.left ? sideUri(root, entry.left) : undefined,
    entry.right ? sideUri(root, entry.right) : undefined,
  ])
}

export async function openFileDiff(model: RepoModel, commit: CommitView, file: ChangedFile) {
  const { left, right } = fileDiffSides(commit, file)
  const rightUri = sideUri(model.root, right)
  const title = `${basename(file.path)} (${changeLabel(commit)})`
  if (!left || file.status === 'added') {
    await vscode.commands.executeCommand('vscode.open', rightUri, { preview: true })
    return
  }
  await vscode.commands.executeCommand('vscode.diff', sideUri(model.root, left), rightUri, title, {
    preview: true,
  })
}

export async function openCommitDiff(model: RepoModel, commit: CommitView, files: ChangedFile[]) {
  await vscode.commands.executeCommand(
    'vscode.changes',
    commitDiffTitle(commit),
    changesResources(model.root, commitDiffEntries(commit, files)),
  )
}

const interdiffQuerySchema = z.object({ root: z.string(), from: z.string(), to: z.string() })

function interdiffUri(root: string, from: EvolutionEntry, to: EvolutionEntry): vscode.Uri {
  return vscode.Uri.from({
    scheme: INTERDIFF_SCHEME,
    path: `/${from.commitPrefix}..${to.commitPrefix}.diff`,
    query: JSON.stringify({ root, from: from.commitId, to: to.commitId }),
  })
}

export class InterdiffContentProvider implements vscode.TextDocumentContentProvider {
  constructor(private readonly registry: RepoRegistry) {}

  async provideTextDocumentContent(uri: vscode.Uri): Promise<string> {
    let query: z.infer<typeof interdiffQuerySchema>
    try {
      query = interdiffQuerySchema.parse(JSON.parse(uri.query))
    } catch {
      return ''
    }
    const model = this.registry.modelFor(query.root)
    if (!model) {
      return ''
    }
    return interdiffText(model, query.from, query.to)
  }
}

export async function openVersionDiff(
  model: RepoModel,
  commit: CommitView,
  from: EvolutionEntry,
  to: EvolutionEntry,
) {
  const entries = await versionDiffEntries(model, from, to)
  if (entries.length === 0) {
    const document = await vscode.workspace.openTextDocument(interdiffUri(model.root, from, to))
    await vscode.window.showTextDocument(document, { preview: true })
    return
  }
  await vscode.commands.executeCommand(
    'vscode.changes',
    versionDiffTitle(commit, from, to),
    changesResources(model.root, entries),
  )
}

export async function openRangeDiff(
  model: RepoModel,
  title: string,
  fromCommitId: string,
  toCommitId: string,
  files: readonly ChangedFile[],
) {
  await vscode.commands.executeCommand(
    'vscode.changes',
    title,
    changesResources(model.root, rangeDiffEntries(fromCommitId, toCommitId, files)),
  )
}

export async function openRangeFileDiff(
  model: RepoModel,
  fromCommitId: string,
  toCommitId: string,
  file: ChangedFile,
  label: string,
) {
  const [entry] = rangeDiffEntries(fromCommitId, toCommitId, [file])
  const left = entry?.left ? sideUri(model.root, entry.left) : undefined
  const right = entry?.right ? sideUri(model.root, entry.right) : undefined
  if (left && right) {
    const title = `${basename(file.path)} (${label})`
    await vscode.commands.executeCommand('vscode.diff', left, right, title, { preview: true })
  } else if (left ?? right) {
    await vscode.commands.executeCommand('vscode.open', left ?? right, { preview: true })
  }
}

export async function openFileAtRevision(model: RepoModel, commit: CommitView, path: string) {
  const uri = sideUri(model.root, fileAtRevision(commit, path))
  await vscode.commands.executeCommand('vscode.open', uri, { preview: false })
}
