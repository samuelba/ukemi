import * as vscode from 'vscode'
import type { ForgeKind } from '../../../shared/protocol'
import type { CommandEnv } from '../../app/commands/context'
import {
  rangeInFile,
  suggestedRange,
  suggestionOf,
  type LineRange,
} from '../../app/review/suggestion'
import type { ReviewThread } from '../../forge/types'
import { diskPath, headFile, type Session } from './session'

const COPY_SUGGESTION = 'Copy Suggestion'

// A selection of whole lines ends at the start of the line after it.
export function lastLine(range: vscode.Range): number {
  return range.end.character === 0 && range.end.line > range.start.line
    ? range.end.line - 1
    : range.end.line
}

export function documentLines(document: vscode.TextDocument): string[] {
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

async function openOnDisk(session: Session, path: string): Promise<vscode.TextDocument | null> {
  const file = diskPath(session.model.root, path)
  return file
    ? vscode.workspace.openTextDocument(vscode.Uri.file(file)).then(
        (opened) => opened,
        () => null,
      )
    : null
}

async function offerCopy(env: CommandEnv, text: string, lines: readonly string[]): Promise<void> {
  if ((await env.ui.warn(text, COPY_SUGGESTION)) === COPY_SUGGESTION) {
    await env.ui.copy(lines.join('\n'))
  }
}

// Writes the suggested lines into the file, also when lines above them were added or removed
// since the head. Unsaved edits count.
export async function applySuggestion(
  env: CommandEnv,
  session: Session,
  thread: ReviewThread,
  body: string,
  kind: ForgeKind,
): Promise<void> {
  const suggestion = suggestionOf(body)
  if (!suggestion) {
    return
  }
  const range = thread.isOutdated ? null : suggestedRange(suggestion, thread, kind)
  const [head, document] = await Promise.all([
    headFile(session, thread.path),
    openOnDisk(session, thread.path),
  ])
  if (!range || !head || !document) {
    await offerCopy(
      env,
      `Ukemi: could not find the lines of ${thread.path} the suggestion replaces.`,
      suggestion.lines,
    )
    return
  }
  const found = rangeInFile(documentLines(document), head.toString('utf8').split(/\r?\n/), range)
  if (!found) {
    await offerCopy(
      env,
      `Ukemi: lines ${range.start}–${range.end} of ${thread.path} changed since the request's head, so the suggestion was not applied.`,
      suggestion.lines,
    )
    return
  }
  const edit = new vscode.WorkspaceEdit()
  edit.replace(document.uri, ...replacement(document, found, suggestion.lines))
  if (!(await vscode.workspace.applyEdit(edit))) {
    void env.ui.error(`Ukemi: could not apply the suggestion to ${thread.path}.`)
    return
  }
  const start = new vscode.Position(found.start - 1, 0)
  await vscode.window.showTextDocument(document, {
    selection: new vscode.Range(start, start),
    preview: false,
  })
}
