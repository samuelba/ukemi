import * as vscode from 'vscode'
import type { ForgeKind } from '../../../shared/protocol'
import type { CommandEnv, Handler } from '../../app/commands/context'
import { reactionOfEmoji } from '../../app/review/reactions'
import {
  discardReview,
  forgeAction,
  newThreadAt,
  submitReview,
} from '../../app/review/reviewDrafts'
import { movedHead } from '../../app/review/reviewFlow'
import { draftCount } from '../../app/review/reviewSession'
import { suggestionBlock, withSuggestion } from '../../app/review/suggestion'
import { confirm } from '../../app/ui'
import type { ForgeClient, NewReviewThread, PendingReviewApi } from '../../forge/types'
import type { RepoModel } from '../../repo/repoModel'
import { applySuggestion, documentLines, lastLine } from './applySuggestion'
import { commentMarkdown, ReviewNote, UnsentNote } from './reviewNote'
import type { ReviewThreads } from './reviewThreads'
import { placeOf, type Session } from './session'

const REFRESH = 'Refresh'
const COPY_COMMENT = 'Copy Comment'

// Keeps a new comment in view until the threads load again with it, or for good when they cannot.
function showSent(thread: vscode.CommentThread, text: string, forge: ForgeKind): void {
  thread.comments = [
    {
      body: commentMarkdown(text, forge),
      mode: vscode.CommentMode.Preview,
      author: { name: 'You' },
      label: 'Pending',
    },
  ]
  thread.canReply = false
  thread.label = 'Pending · Refresh to edit'
}

export interface CommentsHost {
  env(): CommandEnv
  session(): Session | null
  client(model: RepoModel): Promise<ForgeClient | null>
  // False when the threads could not be loaded.
  reloadThreads(session: Session, options?: { dropDrafts?: boolean }): Promise<boolean>
  reload(session: Session): Promise<void>
}

// Writing to the review: comments, replies, drafts, reactions, suggestions and the verdict.
export class ReviewComments {
  constructor(
    private readonly host: CommentsHost,
    private readonly threads: ReviewThreads,
  ) {}

  commands(): Record<string, Handler> {
    return {
      'ukemi.review.submit': () => this.submit(),
      'ukemi.review.discard': () => this.discard(),
      'ukemi.review.addComment': (reply) => this.addComment(reply as vscode.CommentReply),
      'ukemi.review.suggestChange': (reply) => this.suggestChange(reply as vscode.CommentReply),
      'ukemi.review.addUnsent': (note) => this.addUnsent(note),
      'ukemi.review.applySuggestion': (note) => this.applySuggestion(note),
      'ukemi.review.editComment': (note) => this.editComment(note),
      'ukemi.review.saveComment': (note) => this.saveComment(note),
      'ukemi.review.cancelEdit': (note) => this.cancelEdit(note),
      'ukemi.review.deleteComment': (note) => this.deleteComment(note),
      'ukemi.review.resolveThread': (thread) =>
        this.setResolved(thread as vscode.CommentThread, true),
      'ukemi.review.unresolveThread': (thread) =>
        this.setResolved(thread as vscode.CommentThread, false),
    }
  }

  async react(comment: vscode.Comment, reaction: vscode.CommentReaction): Promise<void> {
    const session = this.host.session()
    const kind = reactionOfEmoji(reaction.label)
    if (!session || !kind || !(comment instanceof ReviewNote) || comment.source.isDraft) {
      return
    }
    const env = this.host.env()
    const api = session.api
    if (!api) {
      void env.ui.info('Ukemi: sign in to GitHub or GitLab to react to comments.')
      return
    }
    const id = comment.source.id
    const isOn = !reaction.authorHasReacted
    const title = isOn ? 'Add the reaction' : 'Remove the reaction'
    if (await forgeAction(env, title, () => api.setReaction(id, kind, isOn))) {
      this.threads.showReaction(session, comment.source, kind, isOn)
    }
  }

  // Runs a write with the signed-in user's pending review, then shows the threads again.
  private async withApi(
    write: (api: PendingReviewApi, session: Session) => Promise<boolean>,
  ): Promise<void> {
    const session = this.host.session()
    if (session?.api && (await write(session.api, session))) {
      await this.host.reloadThreads(session)
    }
  }

  private async addComment(reply: vscode.CommentReply): Promise<void> {
    if (reply.text.trim() === '') {
      return
    }
    const env = this.host.env()
    const existing = this.threads.threadFor(reply.thread)
    if (existing) {
      await this.withApi((api) =>
        forgeAction(env, 'Add the reply', () => api.reply(existing.id, reply.text), reply.text),
      )
      return
    }
    const session = this.host.session()
    const api = session?.api
    const thread = session && api ? await this.newThread(session, reply) : null
    if (
      !session ||
      !api ||
      !thread ||
      !(await forgeAction(env, 'Add the comment', () => api.addThread(thread), reply.text))
    ) {
      return
    }
    showSent(reply.thread, reply.text, session.forgeKind)
    if (await this.host.reloadThreads(session)) {
      reply.thread.dispose()
    }
  }

  private async newThread(
    session: Session,
    reply: vscode.CommentReply,
  ): Promise<NewReviewThread | null> {
    const env = this.host.env()
    const range = reply.thread.range
    const place = range ? await placeOf(session, reply.thread.uri) : null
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
    const moved = await movedHead(await this.host.client(session.model), session.target).catch(
      () => null,
    )
    return moved ? this.staleHead(session, reply.text) : thread
  }

  private async staleHead(session: Session, text: string): Promise<null> {
    const env = this.host.env()
    const choice = await env.ui.warn(
      `Ukemi: #${session.target.number} has new commits. Refresh the review first, so the comment lands on the right lines.`,
      REFRESH,
      COPY_COMMENT,
    )
    if (choice === COPY_COMMENT) {
      await env.ui.copy(text)
    } else if (choice === REFRESH) {
      await vscode.commands.executeCommand('ukemi.review.refresh')
    }
    return null
  }

  // VS Code empties and closes the comment box after any of its buttons, so the text and the
  // commented head lines come back as a comment being edited in the thread.
  private async suggestChange(reply: vscode.CommentReply): Promise<void> {
    const session = this.host.session()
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
    const place = range ? await placeOf(session, thread.uri) : null
    if (!range || place?.side !== 'right') {
      void this.host
        .env()
        .ui.warn(
          'Ukemi: a suggestion replaces lines of the head. Comment on the new side of the diff to suggest a change.',
        )
      return null
    }
    const document = await vscode.workspace.openTextDocument(thread.uri)
    const lines = documentLines(document).slice(range.start.line, lastLine(range) + 1)
    return suggestionBlock(lines, session.forgeKind)
  }

  private async applySuggestion(note: unknown): Promise<void> {
    const session = this.host.session()
    const thread = note instanceof ReviewNote ? this.threads.threadFor(note.parent) : undefined
    if (session && thread && note instanceof ReviewNote) {
      await applySuggestion(this.host.env(), session, thread, note.source.body, session.forgeKind)
    }
  }

  private async addUnsent(note: unknown): Promise<void> {
    if (note instanceof UnsentNote) {
      await this.addComment({ thread: note.parent, text: note.text })
    }
  }

  private editComment(note: unknown): void {
    if (note instanceof ReviewNote && note.source.isDraft) {
      note.setEditing(true)
    }
  }

  private cancelEdit(note: unknown): void {
    if (note instanceof ReviewNote) {
      note.setEditing(false)
      return
    }
    if (!(note instanceof UnsentNote)) {
      return
    }
    const thread = note.parent
    thread.comments = thread.comments.filter((comment) => comment !== note)
    const session = this.host.session()
    if (thread.comments.length === 0) {
      thread.dispose()
    } else if (session) {
      thread.canReply = this.threads.canReply(session, thread)
    }
  }

  private async saveComment(note: unknown): Promise<void> {
    if (!(note instanceof ReviewNote) || !note.source.isDraft) {
      return
    }
    const text = note.text
    await this.withApi((api) =>
      forgeAction(
        this.host.env(),
        'Save the comment',
        () => api.editDraft(note.source.id, text),
        text,
      ),
    )
  }

  private async deleteComment(note: unknown): Promise<void> {
    if (!(note instanceof ReviewNote) || !note.source.isDraft) {
      return
    }
    const env = this.host.env()
    await this.withApi(
      async (api) =>
        (await confirm(env.ui, 'Delete this pending comment?', 'Delete')) &&
        forgeAction(env, 'Delete the comment', () => api.deleteDraft(note.source.id)),
    )
  }

  private async setResolved(created: vscode.CommentThread, isResolved: boolean): Promise<void> {
    const thread = this.threads.threadFor(created)
    if (!thread) {
      return
    }
    const title = isResolved ? 'Resolve the thread' : 'Unresolve the thread'
    await this.withApi((api) =>
      forgeAction(this.host.env(), title, () => api.setResolved(thread.id, isResolved)),
    )
  }

  // A submitted review whose threads cannot be loaded is loaded again in full, so its drafts no
  // longer show as pending.
  async submit(): Promise<void> {
    const session = this.host.session()
    if (!session?.api) {
      return
    }
    const drafts = draftCount(session.review.threads)
    if (
      (await submitReview(this.host.env(), session.api, session.target.number, drafts)) &&
      !(await this.host.reloadThreads(session))
    ) {
      await this.host.reload(session)
    }
  }

  async discard(): Promise<void> {
    const session = this.host.session()
    if (
      session?.api &&
      (await discardReview(
        this.host.env(),
        session.api,
        session.target.number,
        draftCount(session.review.threads),
      ))
    ) {
      await this.host.reloadThreads(session, { dropDrafts: true })
    }
  }
}
