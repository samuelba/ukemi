import type { DragEvent } from 'react'
import type { CiState, CommitCi, CommitView, RequestBadge } from '../../../shared/protocol'
import { staleRequestsNote } from '../../../shared/forgeStale'
import { stackLabel } from '../../../shared/stack'
import { isDesktop, postMessage, vscodeContext } from '../shared/hostApi'
import { refNote, visibleRefs, type Ref } from './refPlacement'
import { RequestHover, TrunkCiHover } from './RequestHover'
import { CiStatusIcon, REQUEST_LABEL } from './requestMeta'

export const BOOKMARK_MIME = 'application/x-ukemi-bookmark'

function stackTitle(request: RequestBadge): string {
  return request.stack
    ? ` — request ${request.stack.position} of ${request.stack.size} in the stack`
    : ''
}

function openExternal(url: string): void {
  postMessage({ type: 'openUrl', url })
}

function HereIcon() {
  return (
    <svg className="svg-icon" viewBox="0 0 16 16" aria-hidden="true">
      <path
        fillRule="evenodd"
        d="M10.833 2.688 C10.086 1.941 9.077 1.514 8.02 1.5 L7.98 1.5 C6.924 1.514 5.915 1.941 5.168 2.688 C4.421 3.435 3.995 4.444 3.98 5.5 C3.967 6.25 4.178 6.987 4.586 7.617 L7.734 14 L8.267 14 L11.414 7.617 C11.823 6.987 12.034 6.25 12.02 5.5 C12.006 4.444 11.58 3.435 10.833 2.688 Z M8.536 4.669 C8.371 4.559 8.178 4.5 7.98 4.5 C7.715 4.5 7.461 4.605 7.273 4.793 C7.086 4.98 6.98 5.235 6.98 5.5 C6.98 5.698 7.039 5.891 7.149 6.056 C7.259 6.22 7.415 6.348 7.598 6.424 C7.78 6.5 7.981 6.519 8.175 6.481 C8.369 6.442 8.547 6.347 8.687 6.207 C8.827 6.067 8.922 5.889 8.961 5.695 C9 5.501 8.98 5.3 8.904 5.117 C8.828 4.935 8.7 4.778 8.536 4.669 Z"
      />
    </svg>
  )
}

function showCi(request: RequestBadge, ciOnlyMine: boolean): boolean {
  const isOpen = request.state !== 'merged' && request.state !== 'closed'
  return isOpen && (!ciOnlyMine || request.isMine)
}

function onBookmarkDrag(name: string) {
  return (event: DragEvent) => {
    event.stopPropagation()
    event.dataTransfer.setData(BOOKMARK_MIME, name)
    event.dataTransfer.effectAllowed = 'move'
  }
}

// The states of a change. They stay next to its id, wherever the refs go.
export function StateBadges({ commit }: { commit: CommitView }) {
  const isEmptyHere = commit.isWorkingCopy && commit.isEmpty
  if (!commit.isWorkingCopy && !commit.hasConflict && !commit.isDivergent && !commit.isHidden) {
    return null
  }
  return (
    <span className="badges">
      {commit.isWorkingCopy && (
        // The app's graph has room for the words; the extension's sidebar keeps the bare icon.
        <span className={`badge here${isDesktop ? ' labeled' : ''}`} title="you are here">
          <HereIcon />
          {isDesktop && 'you are here'}
        </span>
      )}
      {isEmptyHere && (
        <span className="badge is-empty" title="No file changes yet">
          empty
        </span>
      )}
      {commit.hasConflict && <span className="badge conflict">conflict</span>}
      {commit.isDivergent && <span className="badge divergent">divergent</span>}
      {commit.isHidden && <span className="badge hidden">hidden</span>}
    </span>
  )
}

interface RefBadgesProps {
  commit: CommitView
  refs: readonly Ref[]
  limit: number
  repoId: string
  hasForge: boolean
  trunkName: string | null
}

export function RefBadges({ refs, limit, ...context }: RefBadgesProps) {
  const { shown, hiddenCount } = visibleRefs(refs, limit)
  return (
    <>
      {shown.map((ref) => (
        <RefBadge key={`${ref.kind}-${ref.label}`} gitRef={ref} {...context} />
      ))}
      {hiddenCount > 0 && <span className="badge more">+{hiddenCount}</span>}
    </>
  )
}

function refTitle(ref: Ref): string {
  const note = refNote(ref)
  return note ? `${ref.label} (${note})` : ref.label
}

function RefBadge({
  gitRef: ref,
  commit,
  repoId,
  hasForge,
  trunkName,
}: Omit<RefBadgesProps, 'refs' | 'limit'> & { gitRef: Ref }) {
  const label = <span className="badge-label">{ref.label}</span>
  switch (ref.kind) {
    case 'local': {
      const { name, synced, conflict } = ref.bookmark
      return (
        <span
          className={`badge bookmark${synced ? '' : ' unsynced'}${conflict ? ' conflict' : ''}`}
          title={refTitle(ref)}
          draggable
          onDragStart={onBookmarkDrag(name)}
          data-vscode-context={vscodeContext({
            webviewSection: 'ukemi.bookmark',
            repoId,
            commitId: commit.commitId,
            bookmark: name,
            isSynced: synced,
            isTrunk: commit.isTrunk,
            isTrunkBookmark: name === trunkName,
            hasForge,
          })}
        >
          <i className="codicon codicon-bookmark" />
          {label}
          {!synced && !conflict && <span className="badge-mark">*</span>}
          {conflict && <span className="badge-mark">??</span>}
        </span>
      )
    }
    case 'remote':
      return (
        <span
          className="badge bookmark remote"
          title={refTitle(ref)}
          data-vscode-context={vscodeContext({
            webviewSection: 'ukemi.bookmark',
            repoId,
            commitId: commit.commitId,
            bookmark: ref.bookmark.name,
            remote: ref.bookmark.remote,
            isRemoteOnly: true,
            isTracked: ref.bookmark.tracked,
          })}
        >
          <i className="codicon codicon-cloud" />
          {label}
        </span>
      )
    case 'tag':
      return (
        <span className="badge tag" title={`tag ${ref.label}`}>
          <i className="codicon codicon-tag" />
          {label}
        </span>
      )
    case 'workspace':
      return (
        <span
          className="badge workspace"
          title={`workspace ${ref.name}`}
          data-vscode-context={vscodeContext({
            webviewSection: 'ukemi.workspace',
            repoId,
            workspace: ref.name,
            isDefault: ref.name === 'default',
          })}
        >
          <i className="codicon codicon-folder" />
          {label}
        </span>
      )
  }
}

interface RefRowProps extends RefBadgesProps {
  ciOnlyMine: boolean
  refreshError: string | undefined
  // Set on the trunk row only, when the trunk's CI is shown.
  trunkCi?: CommitCi
}

// The second line of a row: the refs, unless they are inline, then the trunk's CI and the requests.
export function RefRow({ ciOnlyMine, refreshError, trunkCi, ...refProps }: RefRowProps) {
  const { commit, refs, repoId, trunkName } = refProps
  const ownCi = trunkCi && commit.isTrunk && trunkCi.commitId === commit.commitId ? trunkCi : null
  if (refs.length === 0 && commit.requests.length === 0 && !ownCi) {
    return null
  }
  return (
    <div className="ref-row">
      <RefBadges {...refProps} />
      {ownCi && (
        <TrunkCiBadge
          trunkCi={ownCi}
          trunkName={trunkName ?? 'trunk'}
          refreshError={refreshError}
        />
      )}
      {commit.requests.map((request) => (
        <RequestBadge
          key={`pr-${request.number}`}
          request={request}
          repoId={repoId}
          commitId={commit.commitId}
          ciOnlyMine={ciOnlyMine}
          refreshError={refreshError}
        />
      ))}
    </div>
  )
}

const CI_LABEL: Record<CiState, string> = {
  success: 'passed',
  failure: 'failed',
  pending: 'running',
  manual: 'waiting',
  skipped: 'skipped',
  none: 'no CI',
}

function TrunkCiBadge({
  trunkCi,
  trunkName,
  refreshError,
}: {
  trunkCi: CommitCi
  trunkName: string
  refreshError: string | undefined
}) {
  const url = trunkCi.pipelineUrl
  return (
    <TrunkCiHover trunkCi={trunkCi} trunkName={trunkName} refreshError={refreshError}>
      <span className={`badge request trunk-ci${refreshError ? ' stale' : ''}`}>
        <i className="codicon codicon-pulse" />
        <span className="request-state">{CI_LABEL[trunkCi.ci]}</span>
        <CiStatusIcon state={trunkCi.ci} />
        {url && (
          <button
            type="button"
            className="request-link"
            title="Open the pipeline in the browser"
            onClick={(event) => {
              event.stopPropagation()
              openExternal(url)
            }}
          >
            <i className="codicon codicon-link-external" />
          </button>
        )}
      </span>
    </TrunkCiHover>
  )
}

function RequestBadge({
  request,
  repoId,
  commitId,
  ciOnlyMine,
  refreshError,
}: {
  request: RequestBadge
  repoId: string
  commitId: string
  ciOnlyMine: boolean
  refreshError: string | undefined
}) {
  const details = showCi(request, ciOnlyMine)
  const staleNote = refreshError ? `\n${staleRequestsNote(refreshError)}` : ''
  const badge = (
    <span
      className={`badge request request-${request.state}${refreshError ? ' stale' : ''}`}
      title={
        details
          ? undefined
          : `#${request.number} ${request.title} (${REQUEST_LABEL[request.state]})${stackTitle(request)}${staleNote}`
      }
      data-vscode-context={vscodeContext({
        webviewSection: 'ukemi.request',
        repoId,
        commitId,
        number: request.number,
        isOpen: request.state !== 'merged' && request.state !== 'closed',
        isMerged: request.state === 'merged',
        isStacked: request.stack !== undefined,
      })}
    >
      <i className="codicon codicon-git-pull-request" />#{request.number}
      {request.stack && (
        <span className="request-stack" title={stackTitle(request).trim()}>
          {stackLabel(request.stack)}
        </span>
      )}
      <span className="request-state">{REQUEST_LABEL[request.state]}</span>
      {details && <CiStatusIcon state={request.ci} />}
      <button
        type="button"
        className="request-link"
        title="Open in browser"
        onClick={(event) => {
          event.stopPropagation()
          openExternal(request.url)
        }}
      >
        <i className="codicon codicon-link-external" />
      </button>
    </span>
  )
  if (!details) {
    return badge
  }
  return (
    <RequestHover request={request} refreshError={refreshError}>
      {badge}
    </RequestHover>
  )
}
