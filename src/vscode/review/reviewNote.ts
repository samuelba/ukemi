import * as vscode from 'vscode'
import { isDraftThread } from '../../app/review/reviewSession'
import type { ReviewComment, ReviewThread } from '../../forge/types'

// A forge comment in a VS Code thread. A draft can be edited in place.
export class ReviewNote implements vscode.Comment {
  body: string | vscode.MarkdownString
  mode = vscode.CommentMode.Preview
  readonly author: vscode.CommentAuthorInformation
  readonly label: string | undefined
  readonly contextValue: string
  readonly timestamp: Date | undefined

  constructor(
    readonly source: ReviewComment,
    readonly parent: vscode.CommentThread,
  ) {
    const timestamp = new Date(source.createdAt)
    this.body = markdown(source.body)
    this.author = { name: source.author ?? (source.isDraft ? 'You' : 'ghost') }
    this.label = source.isDraft ? 'Pending' : undefined
    this.contextValue = source.isDraft ? 'draft' : 'comment'
    this.timestamp = Number.isNaN(timestamp.getTime()) ? undefined : timestamp
  }

  get text(): string {
    return typeof this.body === 'string' ? this.body : this.body.value
  }

  setEditing(isEditing: boolean): void {
    this.mode = isEditing ? vscode.CommentMode.Editing : vscode.CommentMode.Preview
    if (!isEditing) {
      this.body = markdown(this.source.body)
    }
    this.parent.comments = [...this.parent.comments]
  }
}

// The body is markdown from the forge: it renders without commands or HTML.
function markdown(text: string): vscode.MarkdownString {
  return new vscode.MarkdownString(text)
}

export function threadLabel(thread: ReviewThread): string | undefined {
  const parts = [
    ...(isDraftThread(thread) ? ['Pending'] : []),
    ...(thread.line === null ? ['File'] : []),
    ...(thread.isOutdated ? ['Outdated'] : []),
    ...(thread.isResolved ? ['Resolved'] : []),
  ]
  return parts.length > 0 ? parts.join(' · ') : undefined
}

// Decides the thread's buttons: drafts and read-only reviews have no resolve button.
export function threadContext(thread: ReviewThread, canWrite: boolean): string {
  if (!canWrite) {
    return 'readonly'
  }
  if (isDraftThread(thread)) {
    return 'draft'
  }
  return thread.isResolved ? 'resolved' : 'unresolved'
}
