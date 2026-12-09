import * as vscode from 'vscode'
import { isDraftThread } from '../../app/review/reviewSession'
import type { ForgeKind } from '../../../shared/protocol'
import { showEmoji } from '../../app/review/emoji'
import { hardLineBreaks } from '../../app/review/markdownBlocks'
import { REACTION_EMOJI } from '../../app/review/reactions'
import { showSuggestions } from '../../app/review/suggestion'
import { REACTIONS, type Reaction, type ReviewComment, type ReviewThread } from '../../forge/types'

interface NoteOptions {
  forge: ForgeKind
  reactions?: readonly Reaction[]
  canApply?: boolean
}

// A forge comment in a VS Code thread. A draft can be edited in place.
export class ReviewNote implements vscode.Comment {
  body: string | vscode.MarkdownString
  mode = vscode.CommentMode.Preview
  readonly author: vscode.CommentAuthorInformation
  readonly label: string | undefined
  readonly contextValue: string
  readonly timestamp: Date | undefined
  reactions: vscode.CommentReaction[] | undefined
  private readonly forge: ForgeKind

  // `canApply`: a suggestion on lines of the current head.
  constructor(
    readonly source: ReviewComment,
    readonly parent: vscode.CommentThread,
    { forge, reactions: given = source.reactions, canApply = false }: NoteOptions,
  ) {
    const timestamp = new Date(source.createdAt)
    this.forge = forge
    this.body = commentMarkdown(source.body, forge)
    this.author = { name: source.author ?? (source.isDraft ? 'You' : 'ghost') }
    this.label = source.isDraft ? 'Pending' : undefined
    this.contextValue = source.isDraft ? 'draft' : canApply ? 'suggestion' : 'comment'
    this.timestamp = Number.isNaN(timestamp.getTime()) ? undefined : timestamp
    this.reactions = source.isDraft || !given ? undefined : commentReactions(given)
  }

  get text(): string {
    return typeof this.body === 'string' ? this.body : this.body.value
  }

  showReactions(given: readonly Reaction[]): void {
    this.reactions = commentReactions(given)
    this.parent.comments = [...this.parent.comments]
  }

  setEditing(isEditing: boolean): void {
    this.mode = isEditing ? vscode.CommentMode.Editing : vscode.CommentMode.Preview
    this.body = isEditing ? this.source.body : commentMarkdown(this.source.body, this.forge)
    this.parent.comments = [...this.parent.comments]
  }
}

// A comment typed into its thread and not added to the review yet.
export class UnsentNote implements vscode.Comment {
  body: string | vscode.MarkdownString
  readonly mode = vscode.CommentMode.Editing
  readonly author = { name: 'You' }
  readonly label = 'Not added yet'
  readonly contextValue = 'unsent'

  constructor(
    text: string,
    readonly parent: vscode.CommentThread,
  ) {
    this.body = text
  }

  get text(): string {
    return typeof this.body === 'string' ? this.body : this.body.value
  }
}

// Every kind, so the picker offers them all; VS Code shows only those with a count. Without an
// icon, VS Code shows the label, the emoji itself.
function commentReactions(given: readonly Reaction[]): vscode.CommentReaction[] {
  return REACTIONS.map((kind) => {
    const reaction = given.find((each) => each.kind === kind)
    return {
      label: REACTION_EMOJI[kind],
      iconPath: '',
      count: reaction?.count ?? 0,
      authorHasReacted: reaction?.isMine ?? false,
    }
  })
}

// The body is markdown from the forge: it renders without commands or HTML.
export function commentMarkdown(text: string, forge: ForgeKind): vscode.MarkdownString {
  const shown = showEmoji(showSuggestions(text))
  return new vscode.MarkdownString(forge === 'github' ? hardLineBreaks(shown) : shown)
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
