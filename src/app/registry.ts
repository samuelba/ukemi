import { dirname } from 'node:path'
import type { RepoSummary } from '../../shared/protocol'
import { JjRepo } from '../jj/repo'
import type { JjRunner } from '../jj/runner'
import {
  discoverRepos,
  findRepoRootUpwards,
  isJjRepo,
  type DiscoveredRepo,
  type RepoKind,
} from '../repo/discovery'
import { repoLabel } from '../repo/labels'
import { RepoModel } from '../repo/repoModel'
import { errorMessage, type Logger } from '../util/logger'
import { isInside } from '../util/paths'
import { Debouncer } from './debouncer'
import { Emitter, type Disposable } from './events'
import type { Host } from './host'
import {
  readRevsetHistory,
  readView,
  rememberRevset,
  rememberView,
  type GraphView,
} from './rememberedView'
import type { SettingsChange } from './settings'
import { readRemoteHeads } from '../repo/requestRemotes'
import { savedRevsetByLabel } from '../../shared/savedRevsets'

const ACTIVE_REFRESH_DELAY_MS = 400
const BACKGROUND_REFRESH_DELAY_MS = 3_000
// While files keep changing (a build, a checkout), refresh at least this often anyway.
const ACTIVE_REFRESH_MAX_WAIT_MS = 2_000
const BACKGROUND_REFRESH_MAX_WAIT_MS = 15_000
const ACTIVE_REPO_KEY = 'ukemi.activeRepo'
const RESCAN_DELAY_MS = 1_000
const RESCAN_MAX_WAIT_MS = 5_000

// A scanned repository goes when a scan no longer finds it. One added by hand or followed from
// the editor lies outside the scan, so it stays until it is closed or stops being a repository.
type EntrySource = 'scan' | 'kept'

interface RepoEntry {
  root: string
  kind: RepoKind
  source: EntrySource
  model: RepoModel | null
  disposables: Disposable[]
}

export class RepoRegistry implements Disposable {
  private readonly entries = new Map<string, RepoEntry>()
  private activeRoot: string | null = null
  private readonly changeEmitter = new Emitter<void>()
  private readonly modelEmitter = new Emitter<RepoModel>()
  private readonly disposables: Disposable[] = []
  private readonly folderWatchers = new Map<string, Disposable>()
  private readonly rescan = new Debouncer(() => void this.discover())
  private running: Promise<void> | null = null
  private queued: Promise<void> | null = null
  private isDisposed = false

  readonly onDidChange = this.changeEmitter.event
  readonly onDidChangeModel = this.modelEmitter.event

  constructor(
    private readonly runner: JjRunner,
    private readonly logger: Logger,
    private readonly host: Host,
  ) {
    this.disposables.push(
      host.folders.onDidChangeFolders(() => void this.discover()),
      host.folders.onDidChangeActiveFile((path) => void this.followFile(path)),
      host.window.onDidFocus(() => {
        void this.activeModel?.refreshWorkingCopy()
        this.scheduleRescan()
      }),
      this.rescan,
    )
  }

  get activeModel(): RepoModel | null {
    return (this.activeRoot && this.entries.get(this.activeRoot)?.model) || null
  }

  get activeRepoId(): string | null {
    return this.activeRoot
  }

  get models(): RepoModel[] {
    return [...this.entries.values()].flatMap((e) => (e.model ? [e.model] : []))
  }

  modelFor(root: string): RepoModel | null {
    return this.entries.get(root)?.model ?? null
  }

  summaries(): RepoSummary[] {
    const folders = this.host.folders.folders()
    return [...this.entries.values()]
      .map((e) => ({
        id: e.root,
        label: repoLabel(e.root, folders),
        kind: e.kind,
        changedFiles: e.model?.graph?.workingCopyFiles.length ?? 0,
      }))
      .sort((a, b) => a.label.localeCompare(b.label))
  }

  // Runs after any scan in progress, and calls made while one waits share it. Never rejects.
  discover(): Promise<void> {
    if (this.queued) {
      return this.queued
    }
    if (!this.running) {
      this.running = this.scan()
        .catch((error: unknown) =>
          this.logger.error(`finding repositories: ${errorMessage(error)}`),
        )
        .finally(() => {
          this.running = null
        })
      return this.running
    }
    this.queued = this.running.then(() => {
      this.queued = null
      return this.discover()
    })
    return this.queued
  }

  private scheduleRescan(): void {
    this.rescan.schedule(RESCAN_DELAY_MS, RESCAN_MAX_WAIT_MS)
  }

  private async scan(): Promise<void> {
    const config = this.host.settings.read()
    const folders = this.host.folders.folders()
    const perFolder = await Promise.all(
      folders.map((f) =>
        discoverRepos(f.path, {
          maxDepth: config.repoScanDepth,
          exclude: config.repoScanExclude,
        }),
      ),
    )
    const found = perFolder.flat()
    const keptRoots = await this.keptRootsStillRepos()
    if (this.isDisposed) {
      return
    }

    const roots = new Set(found.map((r) => r.root))
    for (const [root, entry] of this.entries) {
      const stays = roots.has(root) || (entry.source === 'kept' && keptRoots.has(root))
      if (!stays) {
        this.disposeEntry(entry)
        this.entries.delete(root)
      }
    }
    for (const repo of found) {
      const existing = this.entries.get(repo.root)
      if (!existing || existing.kind !== repo.kind) {
        if (existing) {
          this.disposeEntry(existing)
        }
        this.entries.set(repo.root, this.createEntry(repo.root, repo.kind, 'scan'))
      }
    }
    this.watchFolders(
      folders.filter((f, i) => !insideJjRepo(f.path, perFolder[i] ?? [])).map((f) => f.path),
    )

    const remembered = this.host.store.get<string>(ACTIVE_REPO_KEY)
    const fallback = this.preferredRoot(remembered)
    await this.setActive(fallback, { remember: false })
    await this.followFile(this.host.folders.activeFile())
  }

  private async keptRootsStillRepos(): Promise<Set<string>> {
    const kept = [...this.entries.values()].filter((e) => e.source === 'kept').map((e) => e.root)
    const stillRepos = await Promise.all(kept.map((root) => isJjRepo(root)))
    return new Set(kept.filter((_, i) => stillRepos[i]))
  }

  // A folder that is a jj repository shows only that one, so nothing new can appear in it.
  private watchFolders(paths: readonly string[]): void {
    const wanted = new Set(paths)
    for (const [path, watcher] of this.folderWatchers) {
      if (!wanted.has(path)) {
        watcher.dispose()
        this.folderWatchers.delete(path)
      }
    }
    for (const path of wanted) {
      if (!this.folderWatchers.has(path)) {
        this.folderWatchers.set(
          path,
          this.host.watchFolder(path, () => this.scheduleRescan()),
        )
      }
    }
  }

  private preferredRoot(remembered: string | undefined): string | null {
    if (this.activeRoot && this.entries.has(this.activeRoot)) {
      return this.activeRoot
    }
    if (remembered && this.entries.has(remembered)) {
      return remembered
    }
    const jjRepo = [...this.entries.values()].find((e) => e.kind === 'jj')
    return jjRepo?.root ?? [...this.entries.keys()][0] ?? null
  }

  async setActive(root: string | null, options: { remember: boolean } = { remember: true }) {
    const changed = root !== this.activeRoot
    this.activeRoot = root
    if (options.remember && root) {
      await this.host.store.update(ACTIVE_REPO_KEY, root)
    }
    this.changeEmitter.fire()
    const model = this.activeModel
    if (model && (changed || !model.graph)) {
      await model.refresh()
    }
  }

  // Each repository can override these, so a change only reaches the ones it affects.
  applyWorkspaceSettings(change?: SettingsChange): void {
    for (const model of this.modelsAffected('workspaces.snapshotOnRefresh', change)) {
      model.setSnapshotOtherWorkspaces(this.host.settings.read(model.root).snapshotOnRefresh)
    }
  }

  applyLineStats(change?: SettingsChange): Promise<void> {
    const models = this.modelsAffected('showLineStats', change)
    return Promise.all(
      models.map((model) =>
        model.setShowLineStats(this.host.settings.read(model.root).showLineStats),
      ),
    ).then(() => undefined)
  }

  // The graph opens with this filter and depth the next time the repository opens.
  rememberView(root: string, view: GraphView): PromiseLike<void> {
    return rememberView(this.host.store, root, view, this.defaultView(root))
  }

  revsetHistory(root: string): string[] {
    return readRevsetHistory(this.host.store, root)
  }

  rememberRevset(root: string, revset: string): PromiseLike<void> {
    return rememberRevset(this.host.store, root, revset)
  }

  // The defaultRevset setting names a saved revset. A name that is not saved leaves the filter.
  private defaultView(root: string): GraphView {
    const config = this.host.settings.read(root)
    const view: GraphView = { filter: config.defaultFilter, depth: config.historyDepth }
    const saved = savedRevsetByLabel(config.savedRevsets, config.defaultRevset)
    return saved ? { ...view, revset: saved.revset } : view
  }

  private modelsAffected(key: string, change: SettingsChange | undefined): RepoModel[] {
    return this.models.filter((model) => !change || change.affects(key, model.root))
  }

  async remove(root: string): Promise<void> {
    const entry = this.entries.get(root)
    if (!entry) {
      return
    }
    this.disposeEntry(entry)
    this.entries.delete(root)
    if (this.activeRoot === root) {
      const remembered = this.host.store.get<string>(ACTIVE_REPO_KEY)
      await this.setActive(this.preferredRoot(remembered), { remember: false })
      return
    }
    this.changeEmitter.fire()
  }

  async addRepo(root: string): Promise<void> {
    const existing = this.entries.get(root)
    if (existing) {
      this.disposeEntry(existing)
    }
    this.entries.set(root, this.createEntry(root, 'jj', 'kept'))
    await this.setActive(root)
  }

  private async followFile(path: string | undefined): Promise<void> {
    if (!path || !this.host.settings.read().followActiveEditor) {
      return
    }
    const root = await findRepoRootUpwards(dirname(path))
    if (!root || root === this.activeRoot) {
      return
    }
    if (!this.entries.has(root)) {
      this.entries.set(root, this.createEntry(root, 'jj', 'kept'))
    }
    await this.setActive(root, { remember: false })
  }

  private createEntry(root: string, kind: RepoKind, source: EntrySource): RepoEntry {
    const entry: RepoEntry = { root, kind, source, model: null, disposables: [] }
    if (kind !== 'jj') {
      return entry
    }
    const config = this.host.settings.read(root)
    const defaults = this.defaultView(root)
    // A remembered view without a revset stays on its filter, even with a default revset.
    const view = readView(this.host.store, root, defaults) ?? defaults
    const repo = new JjRepo(root, this.runner, { requestRemotes: () => readRemoteHeads(root) })
    const model = new RepoModel(repo, this.logger, {
      depth: view.depth,
      filter: view.filter,
      revset: view.revset ?? null,
      snapshotOtherWorkspaces: config.snapshotOnRefresh,
      showLineStats: config.showLineStats,
    })
    entry.model = model
    entry.disposables.push(
      { dispose: model.onDidChange(() => this.handleModelChange(model)) },
      ...this.createWatchers(entry, model),
    )
    return entry
  }

  private handleModelChange(model: RepoModel): void {
    this.modelEmitter.fire(model)
    this.changeEmitter.fire()
  }

  private createWatchers(entry: RepoEntry, model: RepoModel): Disposable[] {
    const refresh = new Debouncer(() => void model.refreshWorkingCopy())
    return [
      refresh,
      this.host.watchRepo(entry.root, {
        onFile: () => {
          model.markDirty()
          this.scheduleRefresh(entry, refresh)
        },
        onOperation: () => void model.refreshIfOperationChanged(),
      }),
    ]
  }

  private scheduleRefresh(entry: RepoEntry, refresh: Debouncer): void {
    if (entry.root === this.activeRoot) {
      refresh.schedule(ACTIVE_REFRESH_DELAY_MS, ACTIVE_REFRESH_MAX_WAIT_MS)
    } else {
      refresh.schedule(BACKGROUND_REFRESH_DELAY_MS, BACKGROUND_REFRESH_MAX_WAIT_MS)
    }
  }

  private disposeEntry(entry: RepoEntry): void {
    entry.disposables.forEach((d) => d.dispose())
  }

  dispose(): void {
    this.isDisposed = true
    this.folderWatchers.forEach((w) => w.dispose())
    this.folderWatchers.clear()
    this.entries.forEach((e) => this.disposeEntry(e))
    this.entries.clear()
    this.disposables.forEach((d) => d.dispose())
    this.changeEmitter.dispose()
    this.modelEmitter.dispose()
  }
}

function insideJjRepo(folder: string, found: readonly DiscoveredRepo[]): boolean {
  return found.some((r) => r.kind === 'jj' && (r.root === folder || isInside(r.root, folder)))
}
