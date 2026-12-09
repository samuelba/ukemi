import * as vscode from 'vscode'
import { shortcodeAt, SHORTCODES } from '../../app/review/emoji'

const COMMENT_BOX_SCHEME = 'comment'

function shortcodeBefore(
  document: vscode.TextDocument,
  position: vscode.Position,
): ReturnType<typeof shortcodeAt> {
  return shortcodeAt(document.lineAt(position.line).text.slice(0, position.character))
}

// Offers emoji for `:shortcode` in the comment boxes of the review. A box for a new comment
// names its controller; a box editing a comment names none, so those count while reviewing.
export function registerEmojiCompletion(
  controllerId: string,
  isReviewing: () => boolean,
): vscode.Disposable {
  const isReviewBox = (document: vscode.TextDocument) => {
    const { scheme, authority } = document.uri
    return (
      scheme === COMMENT_BOX_SCHEME &&
      (authority === controllerId || (authority === '' && isReviewing()))
    )
  }
  const provider: vscode.CompletionItemProvider = {
    provideCompletionItems(document, position) {
      const found = isReviewBox(document) ? shortcodeBefore(document, position) : null
      if (!found) {
        return undefined
      }
      const range = new vscode.Range(position.line, found.start, position.line, position.character)
      return Object.entries(SHORTCODES).map(([name, emoji]) => {
        const item = new vscode.CompletionItem(
          { label: `:${name}:`, description: emoji },
          vscode.CompletionItemKind.Text,
        )
        item.insertText = emoji
        item.filterText = `:${name}:`
        item.range = range
        return item
      })
    },
  }
  // VS Code closes the list once nothing matches and does not open it again on a deletion.
  const reopen = vscode.workspace.onDidChangeTextDocument(({ document, contentChanges }) => {
    const [change] = contentChanges
    const isDeletion = contentChanges.length === 1 && change?.text === '' && change.rangeLength > 0
    if (isDeletion && isReviewBox(document) && shortcodeBefore(document, change.range.start)) {
      void vscode.commands.executeCommand('editor.action.triggerSuggest')
    }
  })
  return vscode.Disposable.from(
    vscode.languages.registerCompletionItemProvider({ scheme: COMMENT_BOX_SCHEME }, provider, ':'),
    reopen,
  )
}
