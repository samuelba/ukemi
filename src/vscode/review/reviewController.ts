import { readFile } from 'node:fs/promises'
import { resolve, sep } from 'node:path'
import * as vscode from 'vscode'
import type { ForgeKind } from '../../../shared/protocol'
import type { CommandEnv, Handler } from '../../app/commands/context'
import { commitView } from '../../app/commitView'
import { Debouncer } from '../../app/debouncer'
import type { Disposable } from '../../app/events'
import {
  commentRanges,
  discardReview,
  forgeAction,
  newThreadAt,
  pendingLabel,
  settleDrafts,
  submitReview,
} from '../../app/review/reviewDrafts'
import { carryPrevious, endReview, fetchReviewHead, movedHead } from '../../app/review/reviewFlow'
import {
  anchorThreads,
  draftCount,
  isDraftThread,
  loadReview,
  loadReviewThreads,
  requestCommits,
  reviewTargetSchema,
  type LoadedReview,
  type ReviewTarget,
  type ThreadAnchor,
} from '../../app/review/reviewSession'
import {
  forgeViewStates,
  localViewStates,
  requestFileAt,
  unviewedFiles,
  viewedCount,
  ViewedStore,
  type ViewState,
} from '../../app/review/viewedFiles'
import { reactionOfEmoji, toggledReactions } from '../../app/review/reactions'
import {
  linesIn,
  suggestedRange,
  suggestionBlock,
  suggestionOf,
  withSuggestion,
  type LineRange,
} from '../../app/review/suggestion'
import { confirm, type PickItem } from '../../app/ui'
import type {
  DiffSide,
  ForgeClient,
  PendingReviewApi,
  Reaction,
  ReactionKind,
  ReviewThread,
} from '../../forge/types'
import type { RepoModel } from '../../repo/repoModel'
import { errorMessage } from '../../util/logger'
import { mapLimited } from '../../util/mapLimited'
import { firstLine } from '../../util/text'
import { openRangeDiff, openRangeFileDiff, revisionOf, revisionUri } from '../diff'
import { NO_THREADS, threadCounts } from '../../app/review/reviewFileTree'
import type { ReviewFiles, ReviewFilesSource } from './reviewFilesView'
import type { RequestsSource, ReviewedRequest } from './requestsView'
import { registerEmojiCompletion } from './emojiCompletion'
import { ReviewNote, threadContext, threadLabel, UnsentNote } from './reviewNote'
import { isInside, relativeInside } from '../../util/paths'

export const REVIEW_CONTROLLER_ID = 'ukemi-review'
const REVIEWING_CONTEXT = 'ukemi.reviewing'
// The view state of the request's file in the active editor; unset for any other editor.
const ACTIVE_FILE_CONTEXT = 'ukemi.review.activeFile'
const STATE_KEY = 'ukemi.review'
const HEAD_CHECK_MS = 5 * 60_000
const DISK_SYNC_DELAY_MS = 500
const DISK_SYNC_MAX_WAIT_MS = 3000
const FILE_READS_AT_ONCE = 8
const VIEWED_WRITES_AT_ONCE = 4
const FETCH_AND_REFRESH = 'Fetch and Refresh'
const SHOW_ALL = 'Show All Changes'

interface Session {
  model: RepoModel
  target: ReviewTarget
  review: LoadedReview
  // The signed-in user's pending review. Null when the forge or its client cannot write one.
  api: PendingReviewApi | null
  viewStates: Map<string, ViewState>
  // GitHub keeps the viewed marks itself; for other forges Ukemi keeps them.
  viewsOnForge: boolean
  threads: vscode.CommentThread[]
  // Right-side threads shown on the file on disk too, while it matches the request's head.
  diskThreads: Map<string, vscode.CommentThread[]>
  // The head's content of each path with threads. A commit's files never change.
  headFiles: Map<string, Promise<Buffer | null>>
  notifiedHead: string | null
  isNotifying: boolean
  fetching: Promise<ReviewTarget> | null
  stopWatching: () => void
  // Reactions given or taken back since the threads were loaded, by comment.
  reactionEdits: Map<string, Reaction[]>
  // Counts the loads of the threads, so only the latest one shows.
  threadLoads: number
}

interface MenuItem extends PickItem {
  run: () => Promise<void>
}

// The file of a forge path, when it is inside the repository.
function diskPath(root: string, path: string): string | null {
  const full = resolve(root, path)
  return isInside(root, full) ? full : null
}

// The forge path of a file on disk, when it is inside the repository.
function repoPath(root: string, file: string): string | null {
  return relativeInside(root, file)?.split(sep).join('/') ?? null
}

// Ukemi's viewed marks are kept per request.
function requestKey(model: RepoModel, target: ReviewTarget): string {
  return target.url || `${model.root}#${target.number}`
}

// A selection of whole lines ends at the start of the line after it.
function lastLine(range: vscode.Range): number {
  return range.end.character === 0 && range.end.line > range.start.line
    ? range.end.line - 1
    : range.end.line
}

function documentLines(document: vscode.TextDocument): string[] {
  return Array.from({ length: document.lineCount }, (_, line) => document.lineAt(line).text)
}

// The span of whole lines to replace and the text replacing it, in the document's line endings.
// Lines removed at the end of the file take the line break before them along.
function replacement(
  document: vscode.TextDocument,
  range: LineRange,
  lines: readonly string[],
): [vscode.Range, string] {
  const eol = document.eol === vscode.EndOfLine.CRLF ? '\r\n' : '\n'
  if (range.end < document.lineCount) {
    return [
      new vscode.Range(range.start - 1, 0, range.end, 0),
      lines.map((line) => `${line}${eol}`).join(''),
    ]
  }
  const end = document.lineAt(range.end - 1).range.end
  if (lines.length === 0 && range.start > 1) {
    return [new vscode.Range(document.lineAt(range.start - 2).range.end, end), '']
  }
  return [new vscode.Range(new vscode.Position(range.start - 1, 0), end), lines.join(eol)]
}

interface DiffPlace {
  side: DiffSide
  path: string
}

function headAnchors(session: Session): ThreadAnchor[] {
  return anchorThreads(session.review.threads, session.review).filter(
    (anchor) => anchor.commitId === session.review.headCommitId && !anchor.thread.isOutdated,
  )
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
  private readonly diskSync = new Debouncer(() => void this.syncAllDisk())
  private pendingRestore: Disposable | null = null
  private session: Session | null = null
  private readonly threadOf = new WeakMap<vscode.CommentThread, ReviewThread>()
  private readonly viewed: ViewedStore
  private readonly filesChanged = new vscode.EventEmitter<void>()
  readonly onDidChange = this.filesChanged.event
  private readonly ranges: vscode.CommentingRangeProvider = {
    provideCommentingRanges: (document) =>
      this.guard('find the lines to comment on', () => this.commentingRanges(document)),
  }

  constructor(
    private readonly env: () => CommandEnv,
    private readonly state: vscode.Memento,
  ) {
    this.viewed = new ViewedStore(state)
    this.item.name = 'Ukemi Review'
    this.item.command = 'ukemi.review.menu'
    this.comments.options = {
      prompt: 'Comment on these lines',
      placeHolder: 'Markdown. The comment stays a draft until you submit the review.',
    }
    this.comments.reactionHandler = (comment, reaction) =>
      this.guard('change the reaction', () => this.react(comment, reaction))
    this.refreshRanges()
    this.subscriptions = [
      vscode.workspace.onDidSaveTextDocument((document) => {
        void this.guard('sync a reviewed file', () => this.syncDisk(document.uri))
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
      'ukemi.review.submit': () => this.submit(),
      'ukemi.review.discard': () => this.discard(),
      'ukemi.review.addComment': (reply) => this.addComment(reply as vscode.CommentReply),
      'ukemi.review.suggestChange': (reply) => this.suggestChange(reply as vscode.CommentReply),
      'ukemi.review.addUnsent': (note) => this.addUnsent(note as UnsentNote),
      'ukemi.review.applySuggestion': (note) => this.applySuggestion(note as ReviewNote),
      'ukemi.review.editComment': (note) => this.editComment(note as ReviewNote),
      'ukemi.review.saveComment': (note) => this.saveComment(note as ReviewNote),
      'ukemi.review.cancelEdit': (note) => this.cancelEdit(note as ReviewNote | UnsentNote),
      'ukemi.review.deleteComment': (note) => this.deleteComment(note as ReviewNote),
      'ukemi.review.resolveThread': (thread) =>
        this.setResolved(thread as vscode.CommentThread, true),
      'ukemi.review.unresolveThread': (thread) =>
        this.setResolved(thread as vscode.CommentThread, false),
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

  // Setting the provider again makes VS Code ask for the ranges of the open editors again.
  private refreshRanges(): void {
    this.comments.commentingRangeProvider = this.ranges
  }

  private cancelRestore(): void {
    this.pendingRestore?.dispose()
    this.pendingRestore = null
  }

  private async open(model: RepoModel, target: ReviewTarget): Promise<boolean> {
    const review = await this.load(model, target)
    if (!review) {
      if (!this.session) {
        await this.state.update(STATE_KEY, undefined)
      }
      return false
    }
    const client = await this.client(model)
    const viewsOnForge = !!client?.viewedFiles && !!client.setFileViewed
    const viewStates = await this.loadViewStates(client, model, target, review)
    this.clear()
    const session: Session = {
      model,
      target,
      review,
      api: client?.pendingReview?.(target.number) ?? null,
      viewStates,
      viewsOnForge,
      threads: [],
      diskThreads: new Map(),
      headFiles: new Map(),
      notifiedHead: null,
      isNotifying: false,
      fetching: null,
      reactionEdits: new Map(),
      threadLoads: 0,
      stopWatching: model.onDidChange(() =>
        this.diskSync.schedule(DISK_SYNC_DELAY_MS, DISK_SYNC_MAX_WAIT_MS),
      ),
    }
    this.session = session
    void this.state.update(STATE_KEY, { root: model.root, target })
    void vscode.commands.executeCommand('setContext', REVIEWING_CONTEXT, true)
    await this.render(session)
    this.filesChanged.fire()
    void this.guard('check the head', () => this.checkHead())
    return this.session === session
  }

  private async loadViewStates(
    client: ForgeClient | null,
    model: RepoModel,
    target: ReviewTarget,
    review: LoadedReview,
  ): Promise<Map<string, ViewState>> {
    if (!client?.viewedFiles || !client.setFileViewed) {
      return localViewStates(
        review.files,
        review.hunks,
        this.viewed.marks(requestKey(model, target)),
      )
    }
    try {
      return forgeViewStates(review.files, await client.viewedFiles(target.number))
    } catch (error: unknown) {
      void this.env().ui.warn(
        `Ukemi: could not load which files of #${target.number} you viewed: ${errorMessage(error)}`,
      )
      return forgeViewStates(review.files, new Map())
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
    const { failed, error } = await this.saveViewed(session, paths, isViewed)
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

  private async saveViewed(
    session: Session,
    paths: readonly string[],
    isViewed: boolean,
  ): Promise<{ failed: readonly string[]; error: unknown }> {
    const { model, target, review } = session
    if (!session.viewsOnForge) {
      const changes = paths.map((path) => [
        path,
        isViewed ? (review.hunks.get(path)?.fingerprint ?? '') : null,
      ])
      return this.viewed.set(requestKey(model, target), Object.fromEntries(changes)).then(
        () => ({ failed: [], error: null }),
        (error: unknown) => ({ failed: paths, error }),
      )
    }
    const client = await this.client(model)
    const setFileViewed = client?.setFileViewed?.bind(client)
    if (!setFileViewed) {
      return { failed: paths, error: new Error('sign in to GitHub or GitLab first') }
    }
    const errors = await mapLimited(paths, VIEWED_WRITES_AT_ONCE, (path) =>
      setFileViewed(target.number, path, isViewed).then(
        () => null,
        (error: unknown) => ({ path, error }),
      ),
    )
    const failures = errors.filter((failure) => failure !== null)
    return { failed: failures.map((failure) => failure.path), error: failures[0]?.error }
  }

  // The request's file a document shows: a revision of its head or fork point, or the file on disk.
  private requestPathOf(session: Session, uri: vscode.Uri): string | null {
    const { model, review } = session
    const revision = revisionOf(uri)
    const path = revision
      ? revision.root === model.root &&
        (revision.commitId === review.headCommitId || revision.commitId === review.forkPointId)
        ? revision.path
        : null
      : uri.scheme === 'file'
        ? repoPath(model.root, uri.fsPath)
        : null
    return path ? (requestFileAt(review.files, path)?.path ?? null) : null
  }

  // The editor title passes the editor's resource; inside the multi-file diff that is the whole
  // diff, so the focused file's editor tells which file it is.
  private fileInEditor(session: Session, resource?: unknown): string | null {
    const uris = [
      resource instanceof vscode.Uri ? resource : undefined,
      vscode.window.activeTextEditor?.document.uri,
    ]
    for (const uri of uris) {
      const path = uri ? this.requestPathOf(session, uri) : null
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
    void vscode.commands.executeCommand('setContext', ACTIVE_FILE_CONTEXT, state)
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
    this.filesChanged.fire()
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

  private async forgeKind(model: RepoModel): Promise<ForgeKind> {
    return (await this.client(model))?.kind ?? 'github'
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
          `Ukemi: #${target.number} has more review comments than Ukemi shows. Open it on the forge to see them all.`,
        )
      }
      return review
    } catch (error: unknown) {
      void env.ui.error(`Ukemi: could not load #${target.number}: ${errorMessage(error)}`)
      return undefined
    }
  }

  private createThread(
    session: Session,
    uri: vscode.Uri,
    anchor: ThreadAnchor,
  ): vscode.CommentThread {
    const { thread } = anchor
    const created = this.comments.createCommentThread(
      uri,
      new vscode.Range(anchor.startLine, 0, anchor.endLine, 0),
      [],
    )
    const onHead = thread.side === 'right' && !thread.isOutdated && thread.line !== null
    created.comments = thread.comments.map(
      (comment) =>
        new ReviewNote(comment, created, {
          reactions: session.reactionEdits.get(comment.id) ?? comment.reactions,
          canApply: onHead && suggestionOf(comment.body) !== null,
        }),
    )
    created.canReply = session.api !== null && !isDraftThread(thread)
    created.label = threadLabel(thread)
    created.contextValue = threadContext(thread, session.api !== null)
    this.threadOf.set(created, thread)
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
      this.createThread(
        session,
        revisionUri(session.model.root, anchor.commitId, anchor.path),
        anchor,
      ),
    )
    this.updateItem(session)
    this.filesChanged.fire()
    await this.syncAllDisk()
  }

  private headFile(session: Session, path: string): Promise<Buffer | null> {
    let loading = session.headFiles.get(path)
    if (!loading) {
      loading = session.model.repo.fileContent(session.review.headCommitId, path).catch(() => {
        session.headFiles.delete(path)
        return null
      })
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
        anchors.map((anchor) => this.createThread(session, uri, anchor)),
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
    if (this.session === session) {
      this.refreshRanges()
    }
  }

  private async syncDisk(uri: vscode.Uri): Promise<void> {
    const session = this.session
    if (!session || uri.scheme !== 'file') {
      return
    }
    const path = repoPath(session.model.root, uri.fsPath)
    if (path && headAnchors(session).some((anchor) => anchor.path === path)) {
      await this.syncDiskPath(session, path)
    }
    this.refreshRanges()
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
      ...(session.api ? [] : ['Read-only: sign in to the forge to comment']),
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
    this.filesChanged.fire()
    this.refreshRanges()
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
      { label: '$(diff-multiple) Show Changes', run: () => this.showChanges(false) },
      ...(viewedCount(session.viewStates) > 0
        ? [{ label: '$(diff-multiple) Show All Changes', run: () => this.showChanges(true) }]
        : []),
      { label: '$(info) Show Overview', run: () => this.showOverview() },
      { label: '$(git-commit) Show Commits…', run: () => this.showCommits() },
      ...(session.api ? [{ label: '$(check-all) Submit Review…', run: () => this.submit() }] : []),
      ...(session.api && draftCount(session.review.threads) > 0
        ? [{ label: '$(discard) Discard Review', run: () => this.discard() }]
        : []),
      { label: '$(refresh) Refresh', run: () => this.refresh() },
      { label: '$(link-external) Open on Forge', run: () => this.openOnForge() },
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
    const viewStates = await this.loadViewStates(
      await this.client(session.model),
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
    this.filesChanged.fire()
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
    const moved = await movedHead(await this.client(session.model), session.target)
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

  // Where a document is in the request's diff: a revision of its head or fork point, or a file
  // on disk that still matches the head.
  private async placeOf(session: Session, uri: vscode.Uri): Promise<DiffPlace | null> {
    const { review, model } = session
    const revision = revisionOf(uri)
    if (revision) {
      if (revision.root !== model.root) {
        return null
      }
      if (revision.commitId === review.headCommitId) {
        return { side: 'right', path: revision.path }
      }
      return revision.commitId === review.forkPointId ? { side: 'left', path: revision.path } : null
    }
    const path = uri.scheme === 'file' ? repoPath(model.root, uri.fsPath) : null
    // Unsaved edits move the lines away from the head's.
    const isDirty = vscode.workspace.textDocuments.some(
      (document) => document.uri.toString() === uri.toString() && document.isDirty,
    )
    return path && !isDirty && (await this.matchesHead(session, path))
      ? { side: 'right', path }
      : null
  }

  private async commentingRanges(document: vscode.TextDocument): Promise<vscode.Range[]> {
    const session = this.session
    const place = session?.api ? await this.placeOf(session, document.uri) : null
    if (!session || !place) {
      return []
    }
    return commentRanges(session.review, place.side, place.path).map(
      ([start, end]) => new vscode.Range(start - 1, 0, end - 1, 0),
    )
  }

  private async reloadThreads(session: Session): Promise<boolean> {
    const load = ++session.threadLoads
    const client = await this.client(session.model)
    const loaded = await loadReviewThreads(
      client,
      session.target.number,
      session.review.headCommitId,
    )
    if (this.session !== session || session.threadLoads !== load) {
      return true
    }
    if (loaded.threadsError) {
      void this.env().ui.warn(`Ukemi: could not reload the review comments: ${loaded.threadsError}`)
      return false
    }
    session.review = { ...session.review, ...loaded }
    session.reactionEdits = new Map()
    await this.render(session)
    return true
  }

  private async addComment(reply: vscode.CommentReply): Promise<void> {
    const session = this.session
    if (!session?.api || reply.text.trim() === '') {
      return
    }
    const api = session.api
    const env = this.env()
    const existing = this.threadOf.get(reply.thread)
    if (existing) {
      const added = await forgeAction(
        env,
        'Add the reply',
        () => api.reply(existing.id, reply.text),
        reply.text,
      )
      if (added) {
        await this.reloadThreads(session)
      }
      return
    }
    const thread = await this.newThread(session, reply)
    if (
      thread &&
      (await forgeAction(env, 'Add the comment', () => api.addThread(thread), reply.text))
    ) {
      reply.thread.dispose()
      await this.reloadThreads(session)
    }
  }

  private async newThread(session: Session, reply: vscode.CommentReply) {
    const env = this.env()
    const range = reply.thread.range
    const place = range ? await this.placeOf(session, reply.thread.uri) : null
    const thread =
      range && place
        ? newThreadAt(
            session.review,
            place.side,
            place.path,
            { start: range.start.line + 1, end: lastLine(range) + 1 },
            reply.text,
          )
        : null
    if (!thread) {
      void env.ui.warn(
        "Ukemi: a comment goes on lines of one hunk of the request's diff, in the head or the fork point, or in a file that still matches the head.",
      )
      return null
    }
    const moved = await movedHead(await this.client(session.model), session.target).catch(
      () => null,
    )
    if (moved) {
      void env.ui.warn(
        `Ukemi: #${session.target.number} has new commits on the forge. Refresh the review first, so the comment lands on the right lines.`,
      )
      return null
    }
    return thread
  }

  // VS Code empties and closes the comment box after any of its buttons, so the text and the
  // commented head lines come back as a comment being edited in the thread.
  private async suggestChange(reply: vscode.CommentReply): Promise<void> {
    const session = this.session
    if (!session?.api || !reply) {
      return
    }
    const block = await this.suggestionFor(session, reply.thread)
    const text = block === null ? reply.text : withSuggestion(reply.text, block)
    if (text.trim() === '') {
      return
    }
    const thread = reply.thread
    thread.comments = [...thread.comments, new UnsentNote(text, thread)]
    thread.canReply = false
    thread.collapsibleState = vscode.CommentThreadCollapsibleState.Expanded
  }

  private async suggestionFor(
    session: Session,
    thread: vscode.CommentThread,
  ): Promise<string | null> {
    const range = thread.range
    const place = range ? await this.placeOf(session, thread.uri) : null
    if (!range || place?.side !== 'right') {
      void this.env().ui.warn(
        'Ukemi: a suggestion replaces lines of the head. Comment on the new side of the diff to suggest a change.',
      )
      return null
    }
    const document = await vscode.workspace.openTextDocument(thread.uri)
    const last = Math.min(lastLine(range), document.lineCount - 1)
    const lines = Array.from(
      { length: last - range.start.line + 1 },
      (_, offset) => document.lineAt(range.start.line + offset).text,
    )
    const kind = await this.forgeKind(session.model)
    return suggestionBlock(lines, kind)
  }

  // Writes the suggested lines into the file on disk, while those lines still match the head.
  private async applySuggestion(note: ReviewNote): Promise<void> {
    const session = this.session
    const thread = note instanceof ReviewNote ? this.threadOf.get(note.parent) : undefined
    const suggestion = thread ? suggestionOf(note.source.body) : null
    if (!session || !thread || !suggestion) {
      return
    }
    const env = this.env()
    const kind = await this.forgeKind(session.model)
    const range = suggestedRange(suggestion, thread, kind)
    const file = diskPath(session.model.root, thread.path)
    const head = await this.headFile(session, thread.path)
    const document =
      range && file && head
        ? await vscode.workspace.openTextDocument(vscode.Uri.file(file)).then(
            (opened) => opened,
            () => null,
          )
        : null
    if (!range || !head || !document) {
      void env.ui.warn(`Ukemi: could not find the lines of ${thread.path} the suggestion replaces.`)
      return
    }
    const onDisk = linesIn(documentLines(document), range)
    const inHead = linesIn(head.toString('utf8').split(/\r?\n/), range)
    if (!onDisk || !inHead || onDisk.join('\n') !== inHead.join('\n')) {
      void env.ui.warn(
        `Ukemi: lines ${range.start}–${range.end} of ${thread.path} differ from the request's head, so the suggestion was not applied.`,
      )
      return
    }
    const edit = new vscode.WorkspaceEdit()
    edit.replace(document.uri, ...replacement(document, range, suggestion.lines))
    if (!(await vscode.workspace.applyEdit(edit))) {
      void env.ui.error(`Ukemi: could not apply the suggestion to ${thread.path}.`)
      return
    }
    const start = new vscode.Position(range.start - 1, 0)
    await vscode.window.showTextDocument(document, {
      selection: new vscode.Range(start, start),
      preview: false,
    })
  }

  private async addUnsent(note: UnsentNote): Promise<void> {
    if (note instanceof UnsentNote) {
      await this.addComment({ thread: note.parent, text: note.text })
    }
  }

  private async react(comment: vscode.Comment, reaction: vscode.CommentReaction): Promise<void> {
    const session = this.session
    const kind = reactionOfEmoji(reaction.label)
    if (!session || !kind || !(comment instanceof ReviewNote) || comment.source.isDraft) {
      return
    }
    const env = this.env()
    const api = session.api
    if (!api) {
      void env.ui.info('Ukemi: sign in to the forge to react to comments.')
      return
    }
    const id = comment.source.id
    const isOn = !reaction.authorHasReacted
    const title = isOn ? 'Add the reaction' : 'Remove the reaction'
    if (await forgeAction(env, title, () => api.setReaction(id, kind, isOn))) {
      this.reacted(session, comment.source, kind, isOn)
    }
  }

  // Shows the reaction on every thread showing the comment, without loading the threads again.
  private reacted(
    session: Session,
    source: ReviewNote['source'],
    kind: ReactionKind,
    isOn: boolean,
  ): void {
    if (this.session !== session) {
      return
    }
    const before = session.reactionEdits.get(source.id) ?? source.reactions ?? []
    const after = toggledReactions(before, kind, isOn)
    session.reactionEdits.set(source.id, after)
    const shown = [...session.threads, ...[...session.diskThreads.values()].flat()]
    for (const thread of shown) {
      for (const note of thread.comments) {
        if (note instanceof ReviewNote && note.source.id === source.id) {
          note.showReactions(after)
        }
      }
    }
  }

  private editComment(note: ReviewNote): void {
    if (note?.source.isDraft) {
      note.setEditing(true)
    }
  }

  private cancelEdit(note: ReviewNote | UnsentNote): void {
    if (!(note instanceof UnsentNote)) {
      note?.setEditing(false)
      return
    }
    const thread = note.parent
    thread.comments = thread.comments.filter((comment) => comment !== note)
    if (thread.comments.length === 0) {
      thread.dispose()
      return
    }
    thread.canReply = true
  }

  private async saveComment(note: ReviewNote): Promise<void> {
    const session = this.session
    if (!session?.api || !note?.source.isDraft) {
      return
    }
    const api = session.api
    const text = note.text
    const saved = await forgeAction(
      this.env(),
      'Save the comment',
      () => api.editDraft(note.source.id, text),
      text,
    )
    if (saved) {
      await this.reloadThreads(session)
    }
  }

  private async deleteComment(note: ReviewNote): Promise<void> {
    const session = this.session
    if (!session?.api || !note?.source.isDraft) {
      return
    }
    const api = session.api
    const env = this.env()
    const agreed = await confirm(env.ui, 'Delete this pending comment?', 'Delete')
    if (
      agreed &&
      (await forgeAction(env, 'Delete the comment', () => api.deleteDraft(note.source.id)))
    ) {
      await this.reloadThreads(session)
    }
  }

  private async setResolved(created: vscode.CommentThread, isResolved: boolean): Promise<void> {
    const session = this.session
    const thread = created ? this.threadOf.get(created) : undefined
    if (!session?.api || !thread) {
      return
    }
    const api = session.api
    const title = isResolved ? 'Resolve the thread' : 'Unresolve the thread'
    if (await forgeAction(this.env(), title, () => api.setResolved(thread.id, isResolved))) {
      await this.reloadThreads(session)
    }
  }

  private async submit(): Promise<void> {
    const session = this.session
    if (!session?.api) {
      return
    }
    const drafts = draftCount(session.review.threads)
    if (
      (await submitReview(this.env(), session.api, session.target.number, drafts)) &&
      !(await this.reloadThreads(session))
    ) {
      await this.reload(session, session.target)
    }
  }

  private async discard(): Promise<void> {
    const session = this.session
    if (!session?.api) {
      return
    }
    const drafts = draftCount(session.review.threads)
    if (await discardReview(this.env(), session.api, session.target.number, drafts)) {
      await this.reloadThreads(session)
    }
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
    this.filesChanged.dispose()
  }
}
