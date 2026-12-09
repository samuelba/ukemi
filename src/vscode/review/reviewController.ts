import * as vscode from 'vscode'
import type { CommandEnv, Handler } from '../../app/commands/context'
import { commitView } from '../../app/commitView'
import { Debouncer } from '../../app/debouncer'
import type { Disposable } from '../../app/events'
import { commentRanges, pendingLabel, settleDrafts } from '../../app/review/reviewDrafts'
import { NO_THREADS, threadCounts } from '../../app/review/reviewFileTree'
import { carryPrevious, endReview, fetchReviewHead, movedHead } from '../../app/review/reviewFlow'
import {
  draftCount,
  loadReview,
  loadReviewThreads,
  requestCommits,
  reviewTargetSchema,
  type LoadedReview,
  type ReviewTarget,
  withoutDrafts,
} from '../../app/review/reviewSession'
import {
  unviewedFiles,
  viewedCount,
  ViewedStore,
  type ViewState,
} from '../../app/review/viewedFiles'
import type { PickItem } from '../../app/ui'
import type { ForgeClient } from '../../forge/types'
import type { RepoModel } from '../../repo/repoModel'
import { errorMessage } from '../../util/logger'
import { firstLine } from '../../util/text'
import { openRangeDiff, openRangeFileDiff } from '../diff'
import { registerEmojiCompletion } from './emojiCompletion'
import type { RequestsSource, ReviewedRequest } from './requestsView'
import { ReviewComments } from './reviewComments'
import type { ReviewFiles, ReviewFilesSource } from './reviewFilesView'
import { ReviewThreads } from './reviewThreads'
import { keepsViewedOnForge, loadViewStates, saveViewed } from './reviewViewed'
import { newSession, placeOf, requestPathOf, type Session } from './session'

export const REVIEW_CONTROLLER_ID = 'ukemi-review'
const REVIEWING_CONTEXT = 'ukemi.reviewing'
// The view state of the request's file in the active editor; unset for any other editor.
const ACTIVE_FILE_CONTEXT = 'ukemi.review.activeFile'
// Whether the review takes comments, and whether it has drafts to submit or discard.
const CAN_WRITE_CONTEXT = 'ukemi.review.canWrite'
const HAS_DRAFTS_CONTEXT = 'ukemi.review.hasDrafts'
const STATE_KEY = 'ukemi.review'
const HEAD_CHECK_MS = 5 * 60_000
const DISK_SYNC_DELAY_MS = 500
const DISK_SYNC_MAX_WAIT_MS = 3000
const FETCH_AND_REFRESH = 'Fetch and Refresh'
const SHOW_ALL = 'Show All Changes'

function setContext(key: string, value: unknown): void {
  void vscode.commands.executeCommand('setContext', key, value)
}

interface MenuItem extends PickItem {
  run: () => Promise<void>
}

// Shows a checked-out request: its full diff, its review threads in the editors, and a status bar
// entry with the review's actions. One review at a time, kept across reloads of the window.
export class ReviewController implements vscode.Disposable, ReviewFilesSource, RequestsSource {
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
  private readonly diskSync = new Debouncer(() => void this.syncDisk())
  private pendingRestore: Disposable | null = null
  private session: Session | null = null
  // Counts the reviews being opened, so a later one wins over a restore still loading.
  private opening = 0
  private readonly threads = new ReviewThreads(this.comments, () => this.session)
  private readonly writes: ReviewComments
  private readonly viewed: ViewedStore
  private readonly changed = new vscode.EventEmitter<void>()
  readonly onDidChange = this.changed.event
  private readonly ranges: vscode.CommentingRangeProvider = {
    provideCommentingRanges: (document) =>
      this.guard('find the lines to comment on', () => this.commentingRanges(document)),
  }

  constructor(
    private readonly env: () => CommandEnv,
    private readonly state: vscode.Memento,
  ) {
    this.viewed = new ViewedStore(state)
    this.writes = new ReviewComments(
      {
        env,
        session: () => this.session,
        client: (model) => this.client(model),
        reloadThreads: (session, options) => this.reloadThreads(session, options),
        reload: (session) => this.reload(session, session.target),
      },
      this.threads,
    )
    this.item.name = 'Ukemi Review'
    this.item.command = 'ukemi.review.menu'
    this.comments.options = {
      prompt: 'Comment on these lines',
      placeHolder: 'Markdown. The comment stays a draft until you submit the review.',
    }
    this.comments.reactionHandler = (comment, reaction) =>
      this.guard('change the reaction', () => this.writes.react(comment, reaction))
    this.refreshRanges()
    this.subscriptions = [
      vscode.workspace.onDidSaveTextDocument((document) => {
        void this.guard('sync a reviewed file', async () => {
          await this.threads.syncFile(document.uri)
          this.refreshRanges()
        })
      }),
      vscode.window.onDidChangeActiveTextEditor(() => this.updateActiveFile()),
      registerEmojiCompletion(REVIEW_CONTROLLER_ID, () => this.session !== null),
      this.onDidChange(() => this.updateActiveFile()),
    ]
    this.timer = setInterval(
      () => void this.guard('check the head', () => this.checkHead()),
      HEAD_CHECK_MS,
    )
  }

  async start(model: RepoModel, target: ReviewTarget): Promise<void> {
    this.cancelRestore()
    const current = this.session?.model.root === model.root ? this.session.target : null
    if (await this.open(model, carryPrevious(current, target))) {
      await this.showChanges(false)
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
      ...this.writes.commands(),
      'ukemi.review.menu': () => this.menu(),
      'ukemi.review.showChanges': () => this.showChanges(false),
      'ukemi.review.showAllChanges': () => this.showChanges(true),
      'ukemi.review.openFile': (path) => this.openFile(path as string),
      'ukemi.review.markViewed': (resource) => this.markInEditor(resource, true),
      'ukemi.review.markNotViewed': (resource) => this.markInEditor(resource, false),
      'ukemi.review.showCommits': () => this.showCommits(),
      'ukemi.review.refresh': () => this.refresh(),
      'ukemi.review.openOnForge': () => this.openOnForge(),
      'ukemi.review.end': () => this.end(),
    }
  }

  reviewedRequest(): ReviewedRequest | null {
    const session = this.session
    return session ? { root: session.model.root, number: session.target.number } : null
  }

  reviewFiles(): ReviewFiles | null {
    const session = this.session
    if (!session) {
      return null
    }
    const threads = threadCounts(session.review.threads)
    return {
      entries: session.review.files.map((file) => ({
        file,
        state: session.viewStates.get(file.path) ?? 'unviewed',
        threads: threads.get(file.path) ?? NO_THREADS,
      })),
    }
  }

  // Shows the marks at once and takes back the ones the forge refuses.
  async setViewed(paths: readonly string[], isViewed: boolean): Promise<void> {
    const session = this.session
    if (!session) {
      return
    }
    const wanted: ViewState = isViewed ? 'viewed' : 'unviewed'
    const before = new Map(paths.map((path) => [path, session.viewStates.get(path) ?? 'unviewed']))
    session.viewStates = new Map([
      ...session.viewStates,
      ...paths.map((path) => [path, wanted] as const),
    ])
    this.viewsChanged(session)
    const client = session.viewsOnForge ? await this.client(session.model) : null
    const { failed, error } = await saveViewed(this.viewed, client, session, paths, isViewed)
    if (failed.length === 0) {
      return
    }
    if (this.session === session) {
      const restored = failed
        .filter((path) => session.viewStates.get(path) === wanted)
        .map((path) => [path, before.get(path) ?? 'unviewed'] as const)
      session.viewStates = new Map([...session.viewStates, ...restored])
      this.viewsChanged(session)
    }
    const what = failed.length === 1 ? failed[0] : `${failed.length} files`
    void this.env().ui.error(
      `Ukemi: could not mark ${what} as ${isViewed ? 'viewed' : 'not viewed'}: ${errorMessage(error)}`,
    )
  }

  private async guard<T>(what: string, task: () => Promise<T>): Promise<T | undefined> {
    try {
      return await task()
    } catch (error: unknown) {
      this.env().logger.warn(`review: could not ${what}: ${errorMessage(error)}`)
      return undefined
    }
  }

  // Setting the provider again makes VS Code ask for the ranges of the open editors again.
  private refreshRanges(): void {
    this.comments.commentingRangeProvider = this.ranges
  }

  private async syncDisk(): Promise<void> {
    const session = this.session
    await this.threads.syncAll()
    if (session && this.session === session) {
      this.refreshRanges()
    }
  }

  private cancelRestore(): void {
    this.pendingRestore?.dispose()
    this.pendingRestore = null
  }

  private async open(model: RepoModel, target: ReviewTarget): Promise<boolean> {
    const attempt = ++this.opening
    const review = await this.load(model, target)
    if (attempt !== this.opening) {
      return false
    }
    if (!review) {
      if (!this.session) {
        await this.state.update(STATE_KEY, undefined)
      }
      return false
    }
    const client = await this.client(model)
    const viewStates = await loadViewStates(this.env(), this.viewed, client, model, target, review)
    if (attempt !== this.opening) {
      return false
    }
    this.clear()
    const session = newSession(model, target, review, {
      forgeKind: client?.kind ?? 'github',
      api: client?.pendingReview?.(target.number) ?? null,
      viewStates,
      viewsOnForge: keepsViewedOnForge(client),
      stopWatching: model.onDidChange(() =>
        this.diskSync.schedule(DISK_SYNC_DELAY_MS, DISK_SYNC_MAX_WAIT_MS),
      ),
    })
    this.session = session
    void this.state.update(STATE_KEY, { root: model.root, target })
    setContext(REVIEWING_CONTEXT, true)
    await this.render(session)
    void this.guard('check the head', () => this.checkHead())
    return this.session === session
  }

  // The editor title passes the editor's resource; inside the multi-file diff that is the whole
  // diff, so the focused file's editor tells which file it is.
  private fileInEditor(session: Session, resource?: unknown): string | null {
    const uris = [
      resource instanceof vscode.Uri ? resource : undefined,
      vscode.window.activeTextEditor?.document.uri,
    ]
    for (const uri of uris) {
      const path = uri ? requestPathOf(session, uri) : null
      if (path) {
        return path
      }
    }
    return null
  }

  private updateActiveFile(): void {
    const session = this.session
    const path = session ? this.fileInEditor(session) : null
    const state = session && path ? (session.viewStates.get(path) ?? 'unviewed') : undefined
    setContext(ACTIVE_FILE_CONTEXT, state)
  }

  private async markInEditor(resource: unknown, isViewed: boolean): Promise<void> {
    const session = this.session
    const path = session ? this.fileInEditor(session, resource) : null
    if (!path) {
      void this.env().ui.info('Ukemi: open a file of the request under review to mark it.')
      return
    }
    await this.setViewed([path], isViewed)
  }

  private viewsChanged(session: Session): void {
    this.changed.fire()
    this.updateItem(session)
  }

  private async openFile(path: string): Promise<void> {
    const session = this.session
    const file = session?.review.files.find((changed) => changed.path === path)
    if (!session || !file) {
      return
    }
    const { review, target } = session
    await openRangeFileDiff(
      session.model,
      review.forkPointId,
      review.headCommitId,
      file,
      `#${target.number}`,
    )
  }

  private client(model: RepoModel): Promise<ForgeClient | null> {
    return this.env()
      .forge.client(model, false)
      .catch(() => null)
  }

  private async load(model: RepoModel, target: ReviewTarget): Promise<LoadedReview | undefined> {
    const env = this.env()
    const client = await this.client(model)
    try {
      const review = await env.ui.progress(`Loading #${target.number}`, () =>
        loadReview(model.repo, client, target),
      )
      if (review.diffError) {
        void env.ui.warn(
          `Ukemi: could not read the diff of #${target.number}, so it takes no new comments: ${review.diffError}`,
        )
      }
      if (review.threadsError) {
        void env.ui.warn(
          `Ukemi: could not load the review comments of #${target.number}: ${review.threadsError}`,
        )
      } else if (review.threadsTruncated) {
        void env.ui.warn(
          `Ukemi: #${target.number} has more review comments than Ukemi shows. Open it in the browser to see them all.`,
        )
      }
      return review
    } catch (error: unknown) {
      void env.ui.error(`Ukemi: could not load #${target.number}: ${errorMessage(error)}`)
      return undefined
    }
  }

  private async render(session: Session): Promise<void> {
    this.updateItem(session)
    this.changed.fire()
    await this.threads.show(session)
    if (this.session === session) {
      this.refreshRanges()
    }
  }

  private updateItem(session: Session): void {
    const { target, review } = session
    const open = review.threads.filter((thread) => !thread.isResolved).length
    const drafts = draftCount(review.threads)
    this.item.text = `$(eye) #${target.number}${drafts > 0 ? ` · ${drafts} pending` : ''}`
    this.item.tooltip = [
      `Reviewing #${target.number}: ${target.title}`,
      `${review.files.length} files changed · ${viewedCount(session.viewStates)} viewed · ${open} open threads`,
      ...(drafts > 0 ? [`${pendingLabel(drafts)}, not submitted yet`] : []),
      ...(session.api ? [] : ['Read-only: sign in to GitHub or GitLab to comment']),
      'Click for the review actions',
    ].join('\n')
    this.item.show()
    setContext(CAN_WRITE_CONTEXT, session.api !== null)
    setContext(HAS_DRAFTS_CONTEXT, session.api !== null && drafts > 0)
  }

  private clear(): void {
    const session = this.session
    if (session) {
      session.stopWatching()
      this.threads.dispose(session)
    }
    this.session = null
    this.changed.fire()
    this.refreshRanges()
    this.item.hide()
    void this.state.update(STATE_KEY, undefined)
    setContext(REVIEWING_CONTEXT, false)
    setContext(CAN_WRITE_CONTEXT, false)
    setContext(HAS_DRAFTS_CONTEXT, false)
  }

  private async menu(): Promise<void> {
    const session = this.session
    if (!session) {
      return
    }
    const items: MenuItem[] = [
      { label: '$(diff-multiple) Show Changes', run: () => this.showChanges(false) },
      ...(viewedCount(session.viewStates) > 0
        ? [{ label: `$(diff-multiple) ${SHOW_ALL}`, run: () => this.showChanges(true) }]
        : []),
      { label: '$(info) Show Overview', run: () => this.showOverview() },
      { label: '$(git-commit) Show Commits…', run: () => this.showCommits() },
      ...(session.api
        ? [{ label: '$(check-all) Submit Review…', run: () => this.writes.submit() }]
        : []),
      ...(session.api && draftCount(session.review.threads) > 0
        ? [{ label: '$(discard) Discard Review…', run: () => this.writes.discard() }]
        : []),
      { label: '$(refresh) Refresh', run: () => this.refresh() },
      { label: '$(link-external) Open in Browser', run: () => this.openOnForge() },
      { label: '$(close) End Review', run: () => this.end() },
    ]
    const choice = await this.env().ui.pick(items, {
      title: `#${session.target.number}: ${session.target.title}`,
    })
    await choice?.run()
  }

  // Leaves out the files marked viewed, unless `all`.
  private async showChanges(all: boolean): Promise<void> {
    const session = this.session
    if (!session) {
      return
    }
    const { model, target, review } = session
    const env = this.env()
    if (review.files.length === 0) {
      void env.ui.info(`Ukemi: #${target.number} changes no files.`)
      return
    }
    const files = all ? review.files : unviewedFiles(review.files, session.viewStates)
    if (files.length === 0) {
      const choice = await env.ui.info(
        `Ukemi: you viewed all ${review.files.length} files of #${target.number}.`,
        SHOW_ALL,
      )
      if (choice === SHOW_ALL) {
        await this.showChanges(true)
      }
      return
    }
    const count = files.length < review.files.length ? ` (${files.length} not viewed)` : ''
    await openRangeDiff(
      model,
      `#${target.number}: ${target.title}${count}`,
      review.forkPointId,
      review.headCommitId,
      files,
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
        label: firstLine(commit.description) || '(no description)',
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

  private async showOverview(): Promise<void> {
    const session = this.session
    if (session) {
      const { model, target } = session
      await vscode.commands.executeCommand('ukemi.requests.openOverview', {
        root: model.root,
        number: target.number,
        title: target.title,
      })
    }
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
    const moved = await movedHead(await this.client(session.model), session.target).catch(
      (error: unknown) => {
        void env.ui.warn(
          `Ukemi: could not check #${session.target.number} for new commits: ${errorMessage(error)}`,
        )
        return null
      },
    )
    const shouldFetch =
      moved !== null &&
      (await env.ui.ask(
        'info',
        `#${session.target.number} has new commits.`,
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
    const client = await this.client(session.model)
    const viewStates = await loadViewStates(
      this.env(),
      this.viewed,
      client,
      session.model,
      target,
      review,
    )
    if (this.session !== session) {
      return
    }
    session.target = target
    session.review = review
    session.viewStates = viewStates
    session.headFiles = new Map()
    session.reactionEdits = new Map()
    session.threadLoads += 1
    void this.state.update(STATE_KEY, { root: session.model.root, target })
    await this.render(session)
  }

  // Only the latest load shows; one that a later load overtook still counts as loaded. Right
  // after a discard, the forge may still list the drafts it deletes.
  private async reloadThreads(session: Session, { dropDrafts = false } = {}): Promise<boolean> {
    const load = ++session.threadLoads
    const loaded = await loadReviewThreads(
      await this.client(session.model),
      session.target.number,
      session.review.headCommitId,
    )
    if (this.session !== session || session.threadLoads !== load) {
      return true
    }
    if (loaded.threadsError) {
      void this.env().ui.warn(`Ukemi: could not reload the review comments: ${loaded.threadsError}`)
      if (dropDrafts) {
        session.review = { ...session.review, threads: withoutDrafts(session.review.threads) }
        await this.render(session)
      }
      return false
    }
    const threads = dropDrafts ? withoutDrafts(loaded.threads) : loaded.threads
    session.review = { ...session.review, ...loaded, threads }
    session.reactionEdits = new Map()
    await this.render(session)
    return true
  }

  // Tells once per new head that the request moved on the forge.
  private async checkHead(): Promise<void> {
    const session = this.session
    if (!session || session.isNotifying) {
      return
    }
    const env = this.env()
    const moved = await movedHead(await this.client(session.model), session.target)
    if (!moved || moved === session.notifiedHead || this.session !== session) {
      return
    }
    session.notifiedHead = moved
    session.isNotifying = true
    const choice = await env.ui
      .info(`Ukemi: #${session.target.number} has new commits.`, FETCH_AND_REFRESH)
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
    const drafts = draftCount(session.review.threads)
    if (
      session.api &&
      !(await settleDrafts(this.env(), session.api, session.target.number, drafts))
    ) {
      return
    }
    if (this.session !== session) {
      return
    }
    this.clear()
    await endReview(this.env(), session.model, session.target)
  }

  private async commentingRanges(document: vscode.TextDocument): Promise<vscode.Range[]> {
    const session = this.session
    const place = session?.api ? await placeOf(session, document.uri) : null
    if (!session || !place) {
      return []
    }
    return commentRanges(session.review, place.side, place.path).map(
      ([start, end]) => new vscode.Range(start - 1, 0, end - 1, 0),
    )
  }

  dispose(): void {
    clearInterval(this.timer)
    this.diskSync.dispose()
    this.cancelRestore()
    if (this.session) {
      this.session.stopWatching()
      this.threads.dispose(this.session)
    }
    this.subscriptions.forEach((subscription) => subscription.dispose())
    this.comments.dispose()
    this.item.dispose()
    this.changed.dispose()
  }
}
