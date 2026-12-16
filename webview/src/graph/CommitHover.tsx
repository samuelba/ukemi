import { useLayoutEffect, useRef, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { staleRequestsNote } from '../../../shared/forgeStale'
import type { CommitView, ViewSettings } from '../../../shared/protocol'
import { splitId } from '../shared/format'
import { RefFace, refClass, RequestFace, requestClass } from './badgeFaces'
import { hoverDetails } from './hoverDetails'
import { placeCard } from './hoverPlacement'
import { refNote, type Ref } from './refPlacement'
import { RelativeTime } from './RelativeTime'
import { useHoveredCommit } from './useHoveredCommit'

const ID_LENGTH = 12

const DATE_FORMAT = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' })

function fullDate(timestamp: string): string {
  const date = new Date(timestamp)
  return Number.isNaN(date.getTime()) ? timestamp : DATE_FORMAT.format(date)
}

const REF_GROUPS: { title: string; kinds: Ref['kind'][] }[] = [
  { title: 'Bookmarks', kinds: ['local', 'remote'] },
  { title: 'Tags', kinds: ['tag'] },
  { title: 'Workspaces', kinds: ['workspace'] },
]

interface CommitHoverProps {
  commitsById: ReadonlyMap<string, CommitView>
  settings: ViewSettings
  refreshError: string | undefined
}

// One card for the whole graph, so the rows keep no hover state.
export function CommitHover({ commitsById, settings, refreshError }: CommitHoverProps) {
  const commitId = useHoveredCommit()
  const commit = commitId === null ? undefined : commitsById.get(commitId)
  return commit
    ? createPortal(
        <CommitCard commit={commit} settings={settings} refreshError={refreshError} />,
        document.body,
      )
    : null
}

function Fact({
  name,
  className,
  children,
}: {
  name: string
  className?: string
  children: ReactNode
}) {
  return (
    <>
      <dt>{name}</dt>
      <dd className={className}>{children}</dd>
    </>
  )
}

function Id({ id, prefix, suffix = '' }: { id: string; prefix: string; suffix?: string }) {
  const parts = splitId(id, prefix, ID_LENGTH)
  return (
    <span className="commit-card-id">
      <span className="id-prefix">{parts.prefix}</span>
      <span className="id-rest">
        {parts.rest}
        {suffix}
      </span>
    </span>
  )
}

function Note({ children }: { children: ReactNode }) {
  return <span className="commit-card-note"> {children}</span>
}

function CommitCard({
  commit,
  settings,
  refreshError,
}: {
  commit: CommitView
  settings: ViewSettings
  refreshError: string | undefined
}) {
  const card = useRef<HTMLDivElement>(null)
  const details = hoverDetails(commit, settings)

  // After every render: a refresh can move the row or change what the card holds.
  useLayoutEffect(() => {
    const node = card.current
    const body = document.querySelector(
      `[data-commit-id="${CSS.escape(commit.commitId)}"] > .commit-body`,
    )
    const head = body?.querySelector(':scope > .commit-head')
    if (!node || !body || !head) {
      return
    }
    const lastLine = body.querySelector(':scope > .ref-row') ?? head
    const { top, left } = head.getBoundingClientRect()
    node.style.maxHeight = 'none'
    const place = placeCard(
      { top, left, bottom: lastLine.getBoundingClientRect().bottom },
      { width: node.offsetWidth, height: node.offsetHeight },
      { width: window.innerWidth, height: window.innerHeight },
    )
    node.style.top = `${place.top}px`
    node.style.left = `${place.left}px`
    node.style.maxHeight = `${place.maxHeight}px`
  })

  return (
    <div className="commit-card" role="tooltip" ref={card}>
      <div className={`commit-card-subject${details.subject ? '' : ' muted'}`}>
        {details.subject || '(no description)'}
      </div>
      {details.body && <div className="commit-card-body">{details.body}</div>}
      <dl className="commit-card-facts">
        <Fact name="Change">
          <Id
            id={commit.changeId}
            prefix={commit.changePrefix}
            suffix={commit.changeOffset === null ? '' : `/${commit.changeOffset}`}
          />
        </Fact>
        <Fact name="Commit">
          <Id id={commit.commitId} prefix={commit.commitPrefix} />
        </Fact>
        <Fact name="Author">
          {commit.author.name}
          <Note>{commit.author.email}</Note>
        </Fact>
        <Fact name="Date">
          {fullDate(commit.committer.timestamp)}
          <Note>
            <RelativeTime timestamp={commit.committer.timestamp} />
          </Note>
        </Fact>
        {details.states.length > 0 && <Fact name="State">{details.states.join(', ')}</Fact>}
        {REF_GROUPS.map(({ title, kinds }) => {
          const refs = details.refs.filter((ref) => kinds.includes(ref.kind))
          return (
            refs.length > 0 && (
              <Fact key={title} name={title} className="commit-card-badges">
                {refs.map((ref) => {
                  const note = refNote(ref)
                  return (
                    <div key={`${ref.kind}-${ref.label}`}>
                      <span className={refClass(ref)}>
                        <RefFace gitRef={ref} />
                      </span>
                      {note && <Note>{note}</Note>}
                    </div>
                  )
                })}
              </Fact>
            )
          )
        })}
        {commit.requests.length > 0 && (
          <Fact name="Requests" className="commit-card-badges">
            {commit.requests.map((request) => (
              <div key={request.number}>
                <span className={requestClass(request, refreshError !== undefined)}>
                  <RequestFace request={request} ciOnlyMine={settings.ciOnlyMine} />
                </span>{' '}
                {request.title}
              </div>
            ))}
            {refreshError && <Note>{staleRequestsNote(refreshError)}</Note>}
          </Fact>
        )}
      </dl>
    </div>
  )
}
