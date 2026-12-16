import type { RequestBadge } from '../../../shared/protocol'
import { stackLabel } from '../../../shared/stack'
import { refNote, type Ref } from './refPlacement'
import { CiStatusIcon, REQUEST_LABEL, showCi } from './requestMeta'

// How badges look, shared by the rows, which add dragging and menus, and the hover card.

const REF_ICON: Record<Ref['kind'], string> = {
  local: 'bookmark',
  remote: 'cloud',
  tag: 'tag',
  workspace: 'folder',
}

export function refClass(ref: Ref): string {
  switch (ref.kind) {
    case 'local': {
      const { synced, conflict } = ref.bookmark
      return `badge bookmark${synced ? '' : ' unsynced'}${conflict ? ' conflict' : ''}`
    }
    case 'remote':
      return 'badge bookmark remote'
    default:
      return `badge ${ref.kind}`
  }
}

export function RefFace({ gitRef: ref }: { gitRef: Ref }) {
  const note = ref.kind === 'local' ? refNote(ref) : null
  return (
    <>
      <i className={`codicon codicon-${REF_ICON[ref.kind]}`} />
      <span className="badge-label">{ref.label}</span>
      {ref.kind === 'local' && note && (
        <>
          <span className="badge-mark" aria-hidden="true">
            {ref.bookmark.conflict ? '??' : '*'}
          </span>
          <span className="sr-only">{note}</span>
        </>
      )}
    </>
  )
}

export function requestClass(request: RequestBadge, isStale: boolean): string {
  return `badge request request-${request.state}${isStale ? ' stale' : ''}`
}

export function RequestFace({
  request,
  ciOnlyMine,
}: {
  request: RequestBadge
  ciOnlyMine: boolean
}) {
  return (
    <>
      <i className="codicon codicon-git-pull-request" />#{request.number}
      {request.stack && <span className="request-stack">{stackLabel(request.stack)}</span>}
      <span className="request-state">{REQUEST_LABEL[request.state]}</span>
      {showCi(request, ciOnlyMine) && <CiStatusIcon state={request.ci} />}
    </>
  )
}
