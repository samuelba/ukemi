import type { CommitView, ViewSettings } from '../../../shared/protocol'
import { listRefs, type Ref } from './refPlacement'
import { statusWords } from './rowStatus'

export interface HoverDetails {
  subject: string
  body: string
  states: string[]
  refs: Ref[]
}

export function hoverDetails(
  commit: CommitView,
  settings: Pick<ViewSettings, 'showGitTags'>,
): HoverDetails {
  const [subject = '', ...body] = commit.description.trim().split('\n')
  return {
    subject,
    body: body.join('\n').trim(),
    // The card names the author, so it need not say that the change is someone else's.
    states: statusWords({ ...commit, isMine: true }),
    refs: listRefs(commit, settings.showGitTags),
  }
}
