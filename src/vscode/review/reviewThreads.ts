import * as vscode from 'vscode'
import { toggledReactions } from '../../app/review/reactions'
import { anchorThreads, isDraftThread, type ThreadAnchor } from '../../app/review/reviewSession'
import { suggestionOf } from '../../app/review/suggestion'
import type { ReactionKind, ReviewThread } from '../../forge/types'
import { mapLimited } from '../../util/mapLimited'
import { revisionUri } from '../diff'
import { ReviewNote, threadContext, threadLabel } from './reviewNote'
import { diskPath, headAnchors, matchesHead, repoPath, type Session } from './session'

const FILE_READS_AT_ONCE = 8

// The review's threads in the editors: on the head and fork point revisions, and on the files on
// disk while they still match the head.
export class ReviewThreads {
  private readonly threadOf = new WeakMap<vscode.CommentThread, ReviewThread>()

  constructor(
    private readonly comments: vscode.CommentController,
    private readonly current: () => Session | null,
  ) {}

  threadFor(created: vscode.CommentThread | undefined): ReviewThread | undefined {
    return created ? this.threadOf.get(created) : undefined
  }

  canReply(session: Session, thread: vscode.CommentThread): boolean {
    const shown = this.threadOf.get(thread)
    return session.api !== null && (shown === undefined || !isDraftThread(shown))
  }

  async show(session: Session): Promise<void> {
    const review = session.review
    this.dispose(session)
    session.threads = anchorThreads(review.threads, review).map((anchor) =>
      this.create(session, revisionUri(session.model.root, anchor.commitId, anchor.path), anchor),
    )
    await this.syncAll()
  }

  async syncAll(): Promise<void> {
    const session = this.current()
    if (!session) {
      return
    }
    const paths = [...new Set(headAnchors(session).map((anchor) => anchor.path))]
    await mapLimited(paths, FILE_READS_AT_ONCE, (path) => this.syncPath(session, path))
  }

  async syncFile(uri: vscode.Uri): Promise<void> {
    const session = this.current()
    if (!session || uri.scheme !== 'file') {
      return
    }
    const path = repoPath(session.model.root, uri.fsPath)
    if (path && headAnchors(session).some((anchor) => anchor.path === path)) {
      await this.syncPath(session, path)
    }
  }

  // Shows the reaction on every thread showing the comment, without loading the threads again.
  showReaction(
    session: Session,
    source: ReviewNote['source'],
    kind: ReactionKind,
    isOn: boolean,
  ): void {
    if (this.current() !== session) {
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

  dispose(session: Session): void {
    session.threads.forEach((thread) => thread.dispose())
    session.diskThreads.forEach((threads) => threads.forEach((thread) => thread.dispose()))
    session.threads = []
    session.diskThreads = new Map()
  }

  private create(session: Session, uri: vscode.Uri, anchor: ThreadAnchor): vscode.CommentThread {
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
          forge: session.forgeKind,
          reactions: session.reactionEdits.get(comment.id) ?? comment.reactions,
          canApply: onHead && suggestionOf(comment.body) !== null,
        }),
    )
    this.threadOf.set(created, thread)
    created.canReply = this.canReply(session, created)
    created.label = threadLabel(thread)
    created.contextValue = threadContext(thread, session.api !== null)
    created.state = thread.isResolved
      ? vscode.CommentThreadState.Resolved
      : vscode.CommentThreadState.Unresolved
    created.collapsibleState =
      thread.isResolved || thread.isOutdated
        ? vscode.CommentThreadCollapsibleState.Collapsed
        : vscode.CommentThreadCollapsibleState.Expanded
    return created
  }

  private async syncPath(session: Session, path: string): Promise<void> {
    const review = session.review
    const matches = await matchesHead(session, path)
    if (this.current() !== session || session.review !== review) {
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
        anchors.map((anchor) => this.create(session, uri, anchor)),
      )
    }
  }
}
