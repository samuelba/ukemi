import type { CommitView, RequestBadge, ViewSettings } from '../../../shared/protocol'
import { stackLabel } from '../../../shared/stack'
import { listRefs, type Ref } from './refPlacement'
import { CI_LABEL, REQUEST_LABEL, showCi } from './requestMeta'
import { statusWords } from './rowStatus'

export interface HoverDetails {
  subject: string
  body: string
  states: string[]
  refs: Ref[]
  requests: { number: number; title: string; status: string }[]
}

function requestStatus(request: RequestBadge, ciOnlyMine: boolean): string {
  const hasCi = request.ci !== 'none' && showCi(request, ciOnlyMine)
  return [
    REQUEST_LABEL[request.state],
    hasCi && `CI ${CI_LABEL[request.ci]}`,
    request.stack && `${stackLabel(request.stack)} in stack`,
  ]
    .filter(Boolean)
    .join(' · ')
}

export function hoverDetails(
  commit: CommitView,
  settings: Pick<ViewSettings, 'showGitTags' | 'ciOnlyMine'>,
): HoverDetails {
  const [subject = '', ...body] = commit.description.trim().split('\n')
  return {
    subject,
    body: body.join('\n').trim(),
    // The card names the author, so it need not say that the change is someone else's.
    states: statusWords({ ...commit, isMine: true }),
    refs: listRefs(commit, settings.showGitTags),
    requests: commit.requests.map((request) => ({
      number: request.number,
      title: request.title,
      status: requestStatus(request, settings.ciOnlyMine),
    })),
  }
}
