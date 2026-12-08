import { readFile } from 'node:fs/promises'
import { isAbsolute, relative, resolve, sep } from 'node:path'
import * as vscode from 'vscode'
import type { CommandEnv, Handler } from '../../app/commands/context'
import { commitView } from '../../app/commitView'
import { Debouncer } from '../../app/debouncer'
import type { Disposable } from '../../app/events'
import { endReview, fetchReviewHead, movedHead } from '../../app/review/reviewFlow'
import {
  anchorThreads,
  loadReview,
  requestCommits,
  reviewTargetSchema,
  type LoadedReview,
  type ReviewTarget,
  type ThreadAnchor,
} from '../../app/review/reviewSession'
import type { PickItem } from '../../app/ui'
import type { ReviewComment, ReviewThread } from '../../forge/types'
import type { RepoModel } from '../../repo/repoModel'
import { errorMessage } from '../../util/logger'
import { mapLimited } from '../../util/mapLimited'
import { openRangeDiff, revisionUri } from '../diff'

export const REVIEW_CONTROLLER_ID = 'ukemi-review'
const REVIEWING_CONTEXT = 'ukemi.reviewing'
const STATE_KEY = 'ukemi.review'
const HEAD_CHECK_MS = 5 * 60_000
const DISK_SYNC_DELAY_MS = 500
const DISK_SYNC_MAX_WAIT_MS = 3000
const FILE_READS_AT_ONCE = 8
const FETCH_AND_REFRESH = 'Fetch and Refresh'

interface Session {
  model: RepoModel
  target: ReviewTarget
  review: LoadedReview
  threads: vscode.CommentThread[]
  // Right-side threads shown on the file on disk too, while it matches the request's head.
  diskThreads: Map<string, vscode.CommentThread[]>
  // The head's content of each path with threads. A commit's files never change.
  headFiles: Map<string, Promise<Buffer | null>>
  notifiedHead: string | null
  isNotifying: boolean
  fetching: Promise<ReviewTarget> | null
  stopWatching: () => void
}

interface MenuItem extends PickItem {
  run: () => Promise<void>
}

function threadLabel(thread: ReviewThread): string | undefined {
  const parts = [
    ...(thread.line === null ? ['File'] : []),
    ...(thread.isOutdated ? ['Outdated'] : []),
    ...(thread.isResolved ? ['Resolved'] : []),
  ]
  return parts.length > 0 ? parts.join(' · ') : undefined
}

// The body is markdown from the forge: it renders without commands or HTML.
function toComment(comment: ReviewComment): vscode.Comment {
  const timestamp = new Date(comment.createdAt)
  return {
    body: new vscode.MarkdownString(comment.body),
    mode: vscode.CommentMode.Preview,
    author: { name: comment.author ?? 'ghost' },
    ...(Number.isNaN(timestamp.getTime()) ? {} : { timestamp }),
  }
}

function firstLine(text: string): string {
  return text.split('\n')[0]?.trim() || '(no description)'
}

// The file of a forge path, when it is inside the repository.
function diskPath(root: string, path: string): string | null {
  const full = resolve(root, path)
  const inside = relative(root, full)
  return inside && !inside.startsWith('..') && !isAbsolute(inside) ? full : null
}

function headAnchors(session: Session): ThreadAnchor[] {
  return anchorThreads(session.review.threads, session.review).filter(
    (anchor) => anchor.commitId === session.review.headCommitId && !anchor.thread.isOutdated,
  )
}

// Shows a checked-out request: its full diff, its review threads in the editors, and a status bar
// entry with the review's actions. One review at a time, kept across reloads of the window.
export class ReviewController implements vscode.Disposable {
  private readonly comments = vscode.comments.createCommentController(
    REVIEW_CONTROLLER_ID,
    'Pull Request Review',
  )
  private readonly item = vscode.window.createStatusBarItem(
    'ukemi.review',
    vscode.StatusBarAlignment.Left,
    49,
  )
  private readonly subscriptions: vscode.Disposable[]
  private readonly timer: ReturnType<typeof setInterval>
  private readonly diskSync = new Debouncer(() => void this.syncAllDisk())
  private pendingRestore: Disposable | null = null
  private session: Session | null = null

  constructor(
    private readonly env: () => CommandEnv,
    private readonly state: vscode.Memento,
  ) {
    this.item.name = 'Ukemi Review'
    this.item.command = 'ukemi.review.menu'
    this.subscriptions = [
      vscode.workspace.onDidSaveTextDocument((document) => {
        void this.guard('sync a reviewed file', () => this.syncDisk(document.uri))
      }),
    ]
    this.timer = setInterval(
      () => void this.guard('check the head', () => this.checkHead()),
      HEAD_CHECK_MS,
    )
  }

  async start(model: RepoModel, target: ReviewTarget): Promise<void> {
    this.cancelRestore()
    this.clear()
    if (await this.open(model, target)) {
      await this.showChanges()
    }
  }

  // Picks up the review the window had open before it reloaded, once its repository is found.
  async restore(): Promise<void> {
    const saved = this.state.get<{ root?: unknown; target?: unknown }>(STATE_KEY)
    const target = reviewTargetSchema.safeParse(saved?.target)
    if (!saved || typeof saved.root !== 'string' || !target.success) {
      await this.state.update(STATE_KEY, undefined)
      return
    }
    const root = saved.root
    const registry = this.env().registry
    const model = registry.modelFor(root)
    if (model) {
      await this.guard('restore the review', () => this.open(model, target.data))
      return
    }
    this.pendingRestore ??= registry.onDidChange(() => {
      const found = registry.modelFor(root)
      if (found && !this.session) {
        this.cancelRestore()
        void this.guard('restore the review', () => this.open(found, target.data))
      }
    })
  }

  commands(): Record<string, Handler> {
    return {
      'ukemi.review.menu': () => this.menu(),
      'ukemi.review.showChanges': () => this.showChanges(),
      'ukemi.review.showCommits': () => this.showCommits(),
      'ukemi.review.refresh': () => this.refresh(),
      'ukemi.review.openOnForge': () => this.openOnForge(),
      'ukemi.review.end': () => this.end(),
    }
  }

  private async guard<T>(what: string, task: () => Promise<T>): Promise<T | undefined> {
    try {
      return await task()
    } catch (error: unknown) {
      this.env().logger.warn(`review: could not ${what}: ${errorMessage(error)}`)
      return undefined
    }
  }

  private cancelRestore(): void {
    this.pendingRestore?.dispose()
    this.pendingRestore = null
  }

  private async open(model: RepoModel, target: ReviewTarget): Promise<boolean> {
    const review = await this.load(model, target)
    if (!review) {
      await this.state.update(STATE_KEY, undefined)
      return false
    }
    this.clear()
    const session: Session = {
      model,
      target,
      review,
      threads: [],
      diskThreads: new Map(),
      headFiles: new Map(),
      notifiedHead: null,
      isNotifying: false,
      fetching: null,
      stopWatching: model.onDidChange(() =>
        this.diskSync.schedule(DISK_SYNC_DELAY_MS, DISK_SYNC_MAX_WAIT_MS),
      ),
    }
    this.session = session
    void this.state.update(STATE_KEY, { root: model.root, target })
    void vscode.commands.executeCommand('setContext', REVIEWING_CONTEXT, true)
    await this.render(session)
    void this.guard('check the head', () => this.checkHead())
    return this.session === session
  }

  private async load(model: RepoModel, target: ReviewTarget): Promise<LoadedReview | undefined> {
    const env = this.env()
    const client = await env.forge.client(model, false).catch(() => null)
    try {
      const review = await env.ui.progress(`Loading #${target.number}`, () =>
        loadReview(model.repo, client, target),
      )
      if (review.threadsError) {
        void env.ui.warn(
          `Ukemi: could not load the review comments of #${target.number}: ${review.threadsError}`,
        )
      } else if (review.threadsTruncated) {
        void env.ui.warn(
          `Ukemi: #${target.number} has more review comments than Ukemi shows. Open it on the forge to see them all.`,
        )
      }
      return review
    } catch (error: unknown) {
      void env.ui.error(`Ukemi: could not load #${target.number}: ${errorMessage(error)}`)
      return undefined
    }
  }

  private createThread(uri: vscode.Uri, anchor: ThreadAnchor): vscode.CommentThread {
    const { thread } = anchor
    const created = this.comments.createCommentThread(
      uri,
      new vscode.Range(anchor.startLine, 0, anchor.endLine, 0),
      thread.comments.map(toComment),
    )
    created.canReply = false
    created.label = threadLabel(thread)
    created.contextValue = thread.isResolved ? 'resolved' : 'unresolved'
    created.state = thread.isResolved
      ? vscode.CommentThreadState.Resolved
      : vscode.CommentThreadState.Unresolved
    created.collapsibleState =
      thread.isResolved || thread.isOutdated
        ? vscode.CommentThreadCollapsibleState.Collapsed
        : vscode.CommentThreadCollapsibleState.Expanded
    return created
  }

  private isCurrent(session: Session, review: LoadedReview): boolean {
    return this.session === session && session.review === review
  }

  private async render(session: Session): Promise<void> {
    const review = session.review
    this.disposeThreads(session)
    session.threads = anchorThreads(review.threads, review).map((anchor) =>
      this.createThread(revisionUri(session.model.root, anchor.commitId, anchor.path), anchor),
    )
    this.updateItem(session)
    await this.syncAllDisk()
  }

  private headFile(session: Session, path: string): Promise<Buffer | null> {
    let loading = session.headFiles.get(path)
    if (!loading) {
      loading = session.model.repo.fileContent(session.review.headCommitId, path).catch(() => null)
      session.headFiles.set(path, loading)
    }
    return loading
  }

  private async matchesHead(session: Session, path: string): Promise<boolean> {
    const file = diskPath(session.model.root, path)
    if (!file) {
      return false
    }
    const [disk, head] = await Promise.all([
      readFile(file).catch(() => null),
      this.headFile(session, path),
    ])
    return disk !== null && head !== null && disk.equals(head)
  }

  private async syncDiskPath(session: Session, path: string): Promise<void> {
    const review = session.review
    const matches = await this.matchesHead(session, path)
    if (!this.isCurrent(session, review)) {
      return
    }
    const file = diskPath(session.model.root, path)
    const shown = session.diskThreads.get(path)
    if (matches === (shown !== undefined) || !file) {
      return
    }
    shown?.forEach((thread) => thread.dispose())
    session.diskThreads.delete(path)
    if (matches) {
      const uri = vscode.Uri.file(file)
      const anchors = headAnchors(session).filter((anchor) => anchor.path === path)
      session.diskThreads.set(
        path,
        anchors.map((anchor) => this.createThread(uri, anchor)),
      )
    }
  }

  private async syncAllDisk(): Promise<void> {
    const session = this.session
    if (!session) {
      return
    }
    const paths = [...new Set(headAnchors(session).map((anchor) => anchor.path))]
    await mapLimited(paths, FILE_READS_AT_ONCE, (path) => this.syncDiskPath(session, path))
  }

  private async syncDisk(uri: vscode.Uri): Promise<void> {
    const session = this.session
    if (!session || uri.scheme !== 'file') {
      return
    }
    const path = relative(session.model.root, uri.fsPath).split(sep).join('/')
    if (headAnchors(session).some((anchor) => anchor.path === path)) {
      await this.syncDiskPath(session, path)
    }
  }

  private updateItem(session: Session): void {
    const { target, review } = session
    const open = review.threads.filter((thread) => !thread.isResolved).length
    this.item.text = `$(git-pull-request) #${target.number}`
    this.item.tooltip = [
      `Reviewing #${target.number}: ${target.title}`,
      `${review.files.length} files changed · ${open} open threads`,
      'Click for the review actions',
    ].join('\n')
    this.item.show()
  }

  private disposeThreads(session: Session): void {
    session.threads.forEach((thread) => thread.dispose())
    session.diskThreads.forEach((threads) => threads.forEach((thread) => thread.dispose()))
    session.threads = []
    session.diskThreads = new Map()
  }

  private clear(): void {
    const session = this.session
    if (session) {
      session.stopWatching()
      this.disposeThreads(session)
    }
    this.session = null
    this.item.hide()
    void this.state.update(STATE_KEY, undefined)
    void vscode.commands.executeCommand('setContext', REVIEWING_CONTEXT, false)
  }

  private async menu(): Promise<void> {
    const session = this.session
    if (!session) {
      return
    }
    const items: MenuItem[] = [
      { label: '$(diff-multiple) Show Changes', run: () => this.showChanges() },
      { label: '$(git-commit) Show Commits…', run: () => this.showCommits() },
      { label: '$(refresh) Refresh', run: () => this.refresh() },
      { label: '$(link-external) Open on Forge', run: () => this.openOnForge() },
      { label: '$(close) End Review', run: () => this.end() },
    ]
    const choice = await this.env().ui.pick(items, {
      title: `#${session.target.number}: ${session.target.title}`,
    })
    await choice?.run()
  }

  private async showChanges(): Promise<void> {
    const session = this.session
    if (!session) {
      return
    }
    const { model, target, review } = session
    if (review.files.length === 0) {
      void this.env().ui.info(`Ukemi: #${target.number} changes no files.`)
      return
    }
    await openRangeDiff(
      model,
      `#${target.number}: ${target.title}`,
      review.forkPointId,
      review.headCommitId,
      review.files,
    )
  }

  private async showCommits(): Promise<void> {
    const session = this.session
    if (!session) {
      return
    }
    const env = this.env()
    const commits = await requestCommits(session.model.repo, session.review)
    const picked = await env.ui.pick(
      commits.map((commit) => ({
        label: firstLine(commit.description),
        description: `${commit.changeId.slice(0, 8)} · ${commit.author.name}`,
        commit,
      })),
      { title: `Commits of #${session.target.number}`, matchOnDescription: true },
    )
    if (!picked) {
      return
    }
    const files = await session.model.repo.files(picked.commit.commitId)
    await env.workbench.openCommitDiff(session.model, commitView(picked.commit), files)
  }

  private async openOnForge(): Promise<void> {
    if (this.session?.target.url) {
      await this.env().ui.openExternal(this.session.target.url)
    }
  }

  // One fetch at a time: the menu's Refresh and the head notice may both ask for it.
  private fetchHead(session: Session): Promise<ReviewTarget> {
    session.fetching ??= this.runFetch(session).finally(() => {
      session.fetching = null
    })
    return session.fetching
  }

  private async runFetch(session: Session): Promise<ReviewTarget> {
    const env = this.env()
    const fetched = await env.operations.run(`Fetch #${session.target.number}`, session.model, () =>
      fetchReviewHead(session.model, session.target),
    )
    if (fetched && !fetched.movedWorkingCopy && fetched.target.headSha !== session.target.headSha) {
      void env.ui.info(
        `Ukemi: your working copy stays where it is. Run "jj new" on the new head of #${session.target.number} to review it there.`,
      )
    }
    return fetched?.target ?? session.target
  }

  private async refresh(): Promise<void> {
    const session = this.session
    if (!session) {
      return
    }
    const env = this.env()
    const client = await env.forge.client(session.model, false).catch(() => null)
    const moved = await movedHead(client, session.target).catch(() => null)
    const shouldFetch =
      moved !== null &&
      (await env.ui.ask(
        'info',
        `#${session.target.number} has new commits on the forge.`,
        { detail: 'Fetch them and review the new head?' },
        FETCH_AND_REFRESH,
      )) === FETCH_AND_REFRESH
    await this.reload(session, shouldFetch ? await this.fetchHead(session) : session.target)
  }

  private async reload(session: Session, target: ReviewTarget): Promise<void> {
    const review = await this.load(session.model, target)
    if (!review || this.session !== session) {
      return
    }
    session.target = target
    session.review = review
    session.headFiles = new Map()
    void this.state.update(STATE_KEY, { root: session.model.root, target })
    await this.render(session)
  }

  // Tells once per new head that the request moved on the forge.
  private async checkHead(): Promise<void> {
    const session = this.session
    if (!session || session.isNotifying) {
      return
    }
    const env = this.env()
    const moved = await movedHead(await env.forge.client(session.model, false), session.target)
    if (!moved || moved === session.notifiedHead || this.session !== session) {
      return
    }
    session.notifiedHead = moved
    session.isNotifying = true
    const choice = await env.ui
      .info(`Ukemi: #${session.target.number} has new commits on the forge.`, FETCH_AND_REFRESH)
      .finally(() => {
        session.isNotifying = false
      })
    if (choice === FETCH_AND_REFRESH && this.session === session) {
      await this.reload(session, await this.fetchHead(session))
    }
  }

  private async end(): Promise<void> {
    const session = this.session
    if (!session) {
      return
    }
    this.clear()
    await endReview(this.env(), session.model, session.target)
  }

  dispose(): void {
    clearInterval(this.timer)
    this.diskSync.dispose()
    this.cancelRestore()
    if (this.session) {
      this.session.stopWatching()
      this.disposeThreads(this.session)
    }
    this.subscriptions.forEach((subscription) => subscription.dispose())
    this.comments.dispose()
    this.item.dispose()
  }
}
