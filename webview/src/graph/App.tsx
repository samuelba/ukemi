import {
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type FocusEvent,
  type KeyboardEvent as ReactKeyboardEvent,
} from 'react'
import { previewDrop, type PreviewDrop } from '../../../shared/dropPreview'
import type { FileIconTheme } from '../../../shared/fileIconTheme'
import type {
  CommitView,
  HostMessage,
  SuggesterView,
  ViewState,
  WebviewMessage,
} from '../../../shared/protocol'
import { title } from '../shared/format'
import { useHostMessages, useIsNarrowerThan } from '../shared/hooks'
import { receivedState } from '../shared/receivedState'
import { postMessage } from '../shared/hostApi'
import { canSquashIntoParent } from './canSquashIntoParent'
import { CommitHover } from './CommitHover'
import { CommitRow } from './CommitRow'
import { insertGaps } from './dropCommit'
import { DescribeDialog, type SuggestionReply } from './DescribeDialog'
import { DropPreviewBar } from './DropPreviewBar'
import { EmptyState } from './EmptyState'
import { isExpanded as isCommitExpanded, toggleExpansion, type Expansion } from './expansion'
import { fileKey, keepKeys, type FileLoad } from './fileLoads'
import { FileIconFonts, FileIconThemeContext } from './FileIcon'
import { previewMovedFile } from './FileList'
import { LANE_WIDTH } from './GraphCell'
import { GraphSearch } from './GraphSearch'
import { withUnchangedObjects } from './keepUnchanged'
import { LoadMoreRow } from './LoadMoreRow'
import { searchCommits, stepMatch } from './matchCommit'
import {
  applyPending,
  dropMessage,
  errorText,
  nextPending,
  previewText,
  resolvePending,
  startPending,
  type PendingDrop,
} from './pendingDrop'
import { PreviewRow } from './PreviewRow'
import { NARROW_TEXT_PX, refLayout } from './refPlacement'
import { revealStep, type PendingReveal } from './reveal'
import { RevsetBar, type RevsetReply } from './RevsetBar'
import { selectedRow, type Selection } from './selection'
import { Toolbar } from './Toolbar'
import { onTreeKeyDown, TREE_ITEM } from './treeNav'

interface Describing {
  commitId: string
  changeId: string
  description: string
  isWorkingCopy: boolean
}

// An applied drop that the host never answers must not keep the preview up.
const APPLY_TIMEOUT_MS = 15_000

export function App() {
  const [state, setState] = useState<ViewState | null>(null)
  const [fileIcons, setFileIcons] = useState<FileIconTheme | null>(null)
  // The desktop app has no host theme and provides its own bundled one around the graph.
  const bundledIcons = useContext(FileIconThemeContext)
  const [files, setFiles] = useState<ReadonlyMap<string, FileLoad>>(new Map())
  const [expansion, setExpansion] = useState<Expansion>({
    expanded: new Set(),
    isWorkingCopyCollapsed: false,
  })
  const requested = useRef(new Set<string>())
  const [selection, setSelection] = useState<Selection | null>(null)
  const announced = useRef<string | null>(null)
  const [reveal, setReveal] = useState<PendingReveal<ViewState['graph'] | null> | null>(null)
  const [describing, setDescribing] = useState<Describing | null>(null)
  const [suggesters, setSuggesters] = useState<SuggesterView[]>([])
  const [suggestionReply, setSuggestionReply] = useState<SuggestionReply | null>(null)
  const [isEditingRevset, setIsEditingRevset] = useState(false)
  // A saved revset picked in the filter menu that waits for the host's check. If jj cannot read
  // it, the revset bar opens with it and the error, as for a typed one.
  const pendingSaved = useRef<string | null>(null)
  const [revsetDraft, setRevsetDraft] = useState<string | null>(null)
  const [revsetHistory, setRevsetHistory] = useState<string[]>([])
  const [revsetReply, setRevsetReply] = useState<RevsetReply | null>(null)
  const replyCount = useRef(0)
  const [isSearching, setIsSearching] = useState(false)
  const [searchText, setSearchText] = useState('')
  const [pending, setPending] = useState<PendingDrop | null>(null)
  const received = useRef<ViewState | null>(null)

  useHostMessages<HostMessage>(
    (message) => {
      switch (message.type) {
        case 'state': {
          const next = receivedState(received.current, message)
          received.current = next
          // A graph the host left out is the one shown, so its commits need no comparing.
          setState((previous) =>
            withUnchangedObjects(
              previous,
              message.graphUnchanged && previous ? { ...next, graph: previous.graph } : next,
            ),
          )
          setPending((previous) => previous && nextPending(previous, next))
          return
        }
        case 'reveal': {
          const commit = state?.graph?.commits.find((c) => c.commitId === message.commitId)
          setSelection({ commitId: message.commitId, changeId: commit?.changeId ?? '' })
          setReveal({ commitId: message.commitId, shownIn: state?.graph ?? null })
          postMessage({ type: 'selectCommit', commitId: message.commitId })
          return
        }
        case 'files':
          setFiles((prev) =>
            new Map(prev).set(fileKey(message.repoId, message.commitId), message.files),
          )
          return
        case 'filesFailed': {
          // Not asked for any more, so the next refresh or a new expand asks again.
          const key = fileKey(message.repoId, message.commitId)
          requested.current.delete(key)
          setFiles((prev) => new Map(prev).set(key, { error: message.error }))
          return
        }
        case 'fileIcons':
          setFileIcons(message.theme)
          return
        case 'suggesters':
          setSuggesters(message.suggesters)
          return
        case 'descriptionSuggestion':
          setSuggestionReply({
            requestId: message.requestId,
            text: message.text,
            error: message.error,
          })
          return
        case 'revsetHistory':
          setRevsetHistory(message.history)
          return
        case 'revsetResult':
          replyCount.current += 1
          setRevsetReply({ id: replyCount.current, revset: message.revset, error: message.error })
          if (pendingSaved.current === message.revset) {
            pendingSaved.current = null
            if (message.error !== null) {
              setRevsetDraft(message.revset)
              setIsEditingRevset(true)
            }
          }
          return
        case 'describe': {
          const commit = state?.graph?.commits.find((c) => c.commitId === message.commitId)
          setDescribing({
            commitId: message.commitId,
            changeId: message.changeId,
            description: message.description,
            isWorkingCopy: commit?.isWorkingCopy ?? false,
          })
          return
        }
      }
    },
    { type: 'ready' } satisfies WebviewMessage,
  )

  // Tools get installed and settings change, so the list is asked for each time.
  const isDescribing = describing !== null
  useEffect(() => {
    if (isDescribing) {
      postMessage({ type: 'listSuggesters' } satisfies WebviewMessage)
    }
  }, [isDescribing])

  const graph = state?.graph ?? null
  const repoId = graph?.repoId ?? ''

  useEffect(() => {
    if (!reveal) {
      return
    }
    const row = document.querySelector(`[data-commit-id="${CSS.escape(reveal.commitId)}"]`)
    const step = revealStep(reveal, graph, row !== null)
    if (step === 'wait') {
      return
    }
    row?.scrollIntoView({ block: 'nearest' })
    setReveal(null)
  }, [reveal, graph])

  const preview = useMemo(() => {
    const drop = pending && graph ? resolvePending(pending, graph.commits) : null
    if (!pending || !graph || !drop) {
      return null
    }
    return {
      drop,
      result: previewDrop(graph.commits, drop, { ghosts: pending.phase === 'preview' }),
    }
  }, [pending, graph])

  const lanes = useMemo(() => {
    const rows = preview?.result.ok
      ? preview.result.rows
      : (graph?.commits ?? []).map((commit) => commit.row)
    return rows.reduce((widest, row) => Math.max(widest, row.width), 1)
  }, [graph, preview])

  const [appRef, isNarrow] = useIsNarrowerThan(NARROW_TEXT_PX + lanes * LANE_WIDTH)

  const commitsById = useMemo(
    () => new Map((graph?.commits ?? []).map((commit) => [commit.commitId, commit])),
    [graph],
  )

  const gaps = useMemo(() => insertGaps(graph?.commits ?? []), [graph])

  const isExpanded = useCallback(
    (commit: CommitView) => isCommitExpanded(expansion, commit),
    [expansion],
  )

  const showLineStats = state?.settings.showLineStats ?? false

  useEffect(() => {
    requested.current = new Set()
    setFiles(new Map())
  }, [showLineStats])

  // Only the shown changes keep their file lists, so the map does not grow with every refresh.
  useEffect(() => {
    if (!graph) {
      return
    }
    const shown = new Set(graph.commits.map((commit) => fileKey(graph.repoId, commit.commitId)))
    for (const key of requested.current) {
      if (!shown.has(key)) {
        requested.current.delete(key)
      }
    }
    setFiles((prev) => keepKeys(prev, shown))
  }, [graph])

  useEffect(() => {
    for (const commit of graph?.commits ?? []) {
      const key = fileKey(repoId, commit.commitId)
      if (!commit.isWorkingCopy && isExpanded(commit) && !requested.current.has(key)) {
        requested.current.add(key)
        postMessage({ type: 'loadFiles', commitId: commit.commitId })
      }
    }
  }, [graph, isExpanded, repoId, showLineStats])

  const retryFiles = useCallback(
    (commit: CommitView) => {
      const key = fileKey(repoId, commit.commitId)
      requested.current.add(key)
      setFiles((prev) => {
        const next = new Map(prev)
        next.delete(key)
        return next
      })
      postMessage({ type: 'loadFiles', commitId: commit.commitId })
    },
    [repoId],
  )

  const toggle = useCallback((commit: CommitView) => {
    setExpansion((prev) => toggleExpansion(prev, commit))
  }, [])

  const startDescribe = useCallback((commit: CommitView) => {
    setDescribing({
      commitId: commit.commitId,
      changeId: commit.changeId,
      description: commit.description,
      isWorkingCopy: commit.isWorkingCopy,
    })
  }, [])

  // Reads the graph through a ref, so the callback, and with it the memoized rows, stays the same
  // across refreshes.
  const graphRef = useRef(graph)
  graphRef.current = graph
  const previewDropsRef = useRef(true)
  previewDropsRef.current = state?.settings.previewDrops ?? true
  const dropCommit = useCallback((drop: PreviewDrop) => {
    const current = graphRef.current
    const started = previewDropsRef.current && current ? startPending(drop, current) : null
    if (started) {
      setPending(started)
    } else {
      postMessage(dropMessage(drop))
    }
  }, [])
  const cancelDrop = useCallback(() => setPending(null), [])

  const selectCommit = useCallback((commitId: string) => {
    const commit = graphRef.current?.commits.find((c) => c.commitId === commitId)
    setSelection({ commitId, changeId: commit?.changeId ?? '' })
    postMessage({ type: 'selectCommit', commitId })
  }, [])

  const selected = useMemo(
    () => (graph ? selectedRow(graph.commits, selection) : null),
    [graph, selection],
  )

  // A snapshot gives the focused change a new commit, so its row mounts afresh and focus would
  // drop to the page. Focus that was in the tree goes back to its tab stop.
  const tree = useRef<HTMLDivElement>(null)
  const hadFocus = useRef(false)
  useEffect(() => {
    const active = document.activeElement
    if (!hadFocus.current || (active && active !== document.body && active.isConnected)) {
      return
    }
    tree.current?.querySelector<HTMLElement>(`${TREE_ITEM}[tabindex="0"]`)?.focus({
      preventScroll: true,
    })
  }, [graph, selected])
  const onTreeBlur = (event: FocusEvent<HTMLDivElement>) => {
    const next = event.relatedTarget
    if (next instanceof Node && event.currentTarget.contains(next)) {
      return
    }
    // A row that unmounts while focused may blur on its way out. Only a real move away counts.
    const left = event.target
    queueMicrotask(() => {
      hadFocus.current = !left.isConnected
    })
  }
  const onKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) =>
    onTreeKeyDown(event, (item) => {
      const commitId = item.dataset.commitId
      if (commitId) {
        selectCommit(commitId)
      } else {
        previewMovedFile(item)
      }
    })

  // Another repository starts with its working copy selected.
  useEffect(() => {
    setSelection(null)
  }, [repoId])

  const closeRevset = useCallback(() => {
    setIsEditingRevset(false)
    setRevsetDraft(null)
  }, [])

  const pickSaved = useCallback((revset: string) => {
    pendingSaved.current = revset
    setRevsetDraft(null)
    postMessage({ type: 'setRevset', revset })
  }, [])

  // Once a revset shows, the bar stays for it. Picking a filter later then closes the bar.
  const shownRevset = graph?.revset ?? null
  // A rejected saved revset seeds the bar only until a revset shows.
  const draftText = shownRevset === null ? revsetDraft : null
  useEffect(() => {
    if (shownRevset !== null) {
      setRevsetDraft(null)
      setIsEditingRevset(false)
    }
  }, [shownRevset])

  const matches = useMemo(
    () => (isSearching && graph ? searchCommits(graph.commits, searchText) : null),
    [isSearching, graph, searchText],
  )
  const matchSet = useMemo(() => (matches ? new Set(matches) : null), [matches])
  const matchIndex = matches && selected ? matches.indexOf(selected) : -1

  const stepSearch = (direction: 1 | -1) => {
    const next = matches ? stepMatch(matches, selected, direction) : null
    if (next) {
      selectCommit(next)
      setReveal({ commitId: next, shownIn: graph })
    }
  }

  const closeSearch = () => {
    setIsSearching(false)
    setSearchText('')
  }

  const openSearch = useCallback(() => {
    setIsSearching(true)
    document.querySelector<HTMLInputElement>('.graph-search-input')?.focus()
  }, [])

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if ((event.ctrlKey || event.metaKey) && !event.altKey && event.key.toLowerCase() === 'f') {
        event.preventDefault()
        openSearch()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [openSearch])

  const isApplying = pending?.phase === 'applying'
  useEffect(() => {
    if (!isApplying) {
      return
    }
    const timer = setTimeout(() => setPending(null), APPLY_TIMEOUT_MS)
    return () => clearTimeout(timer)
  }, [isApplying])

  // Another drag starts over. The preview rows themselves cannot be dragged.
  const isPreviewing = pending?.phase === 'preview'
  useEffect(() => {
    if (!isPreviewing) {
      return
    }
    window.addEventListener('dragstart', cancelDrop, true)
    return () => window.removeEventListener('dragstart', cancelDrop, true)
  }, [isPreviewing, cancelDrop])

  // The host learns about the working copy chosen by default, so its views show the same change.
  useEffect(() => {
    if (selection === null && selected && announced.current !== repoId) {
      announced.current = repoId
      postMessage({ type: 'selectCommit', commitId: selected })
    }
  }, [selection, selected, repoId])

  if (!state) {
    return <EmptyState status="loading" repos={[]} activeRepoId={null} error={null} busy={null} />
  }

  const layout = refLayout(state.settings.refPlacement, isNarrow)

  const filesFor = (commit: CommitView) =>
    commit.isWorkingCopy ? graph?.workingCopyFiles : files.get(fileKey(repoId, commit.commitId))

  const labelOf = (commitId: string) => {
    const commit = commitsById.get(commitId)
    return commit ? title(commit.description) || commit.changeId.slice(0, 8) : commitId.slice(0, 8)
  }

  const applyDrop = () => {
    if (preview?.result.ok && pending) {
      postMessage(dropMessage(preview.drop))
      setPending(applyPending(pending))
    }
  }

  const previewBar = preview && (
    <DropPreviewBar
      key="drop-preview"
      text={
        preview.result.ok
          ? previewText(preview.result.summary, labelOf)
          : errorText(preview.result.error, `“${labelOf(preview.drop.sourceId)}”`)
      }
      canApply={preview.result.ok}
      isApplying={isApplying}
      indent={lanes * LANE_WIDTH + 8}
      onApply={applyDrop}
      onCancel={cancelDrop}
    />
  )

  // The previewed graph, with the bar under the row the dropped change lands on.
  const previewRows = () => {
    const result = preview?.result
    if (!result?.ok) {
      return null
    }
    return result.nodes.flatMap((node, index) => {
      const commit = commitsById.get(node.commitId)
      const row = result.rows[index]
      if (!commit || !row) {
        return []
      }
      const shown = (
        <PreviewRow
          key={node.id}
          node={node}
          commit={commit}
          row={row}
          lanes={lanes}
          changeIdLength={state.settings.changeIdLength}
          refLayout={layout}
        />
      )
      return node.id === result.anchorId ? [shown, previewBar] : [shown]
    })
  }

  return (
    <FileIconThemeContext.Provider value={fileIcons ?? bundledIcons}>
      <FileIconFonts theme={fileIcons} />
      <div className="app" ref={appRef}>
        <Toolbar
          repos={state.repos}
          activeRepoId={state.activeRepoId}
          graph={graph}
          isBusy={state.busy !== null}
          autoFetch={state.autoFetch}
          showGitTags={state.settings.showGitTags}
          isSearching={isSearching}
          savedRevsets={state.settings.savedRevsets}
          onCustomRevset={() => setIsEditingRevset(true)}
          onPickSaved={pickSaved}
          onSearch={() => (isSearching ? closeSearch() : openSearch())}
        >
          {graph && (graph.revset !== null || isEditingRevset) && (
            <RevsetBar
              key={`${graph.repoId}\n${graph.revset ?? ''}\n${draftText ?? ''}`}
              graph={graph}
              history={revsetHistory}
              savedRevsets={state.settings.savedRevsets}
              reply={revsetReply}
              {...(draftText !== null ? { initialText: draftText } : {})}
              onClose={closeRevset}
            />
          )}
          {isSearching && (
            <GraphSearch
              text={searchText}
              matchCount={matches?.length ?? null}
              position={matchIndex >= 0 ? matchIndex + 1 : null}
              onChange={setSearchText}
              onStep={stepSearch}
              onClose={closeSearch}
            />
          )}
        </Toolbar>
        {state.busy && (
          <div className="busy" role="status">
            <div className="busy-bar" />
            <span>{state.busy}…</span>
          </div>
        )}
        {state.error && state.status === 'ready' && (
          <div className="error-box" role="alert">
            <i className="codicon codicon-error" />
            <span className="error-text">{state.error}</span>
            <button
              className="icon-button"
              title="Dismiss"
              onClick={() => postMessage({ type: 'dismissError' })}
            >
              <i className="codicon codicon-close" />
            </button>
          </div>
        )}
        {state.status === 'ready' && graph ? (
          <div
            className={`graph${preview?.result.ok ? ' is-previewing' : ''}`}
            role="tree"
            aria-label="Changes"
            ref={tree}
            onKeyDown={onKeyDown}
            onFocus={() => {
              hadFocus.current = true
            }}
            onBlur={onTreeBlur}
          >
            {previewRows() ??
              graph.commits.flatMap((commit, index) => [
                <CommitRow
                  key={commit.commitId}
                  commit={commit}
                  gapAbove={gaps[index]?.above ?? null}
                  gapBelow={gaps[index]?.below ?? null}
                  gapTop={gaps[index]?.top ?? false}
                  canSquash={canSquashIntoParent(commit, commitsById)}
                  repoId={repoId}
                  lanes={lanes}
                  files={filesFor(commit)}
                  isExpanded={isExpanded(commit)}
                  isSelected={selected === commit.commitId}
                  isTabStop={selected === commit.commitId}
                  isDimmed={matchSet !== null && !matchSet.has(commit.commitId)}
                  hasRemotes={graph.hasRemotes}
                  hasForge={graph.forge !== null}
                  trunkName={graph.trunkName}
                  requestRefreshError={graph.forge?.refreshError}
                  trunkCi={commit.isTrunk ? graph.forge?.trunkCi : undefined}
                  settings={state.settings}
                  refLayout={layout}
                  onToggle={toggle}
                  onRetryFiles={retryFiles}
                  onSelect={selectCommit}
                  onDescribe={startDescribe}
                  onDropCommit={dropCommit}
                />,
                ...(preview && commit.commitId === preview.drop.sourceId ? [previewBar] : []),
              ])}
            {graph.isTruncated && !preview?.result.ok && (
              // A new view starts with a fresh row, which may ask again at the same count.
              <LoadMoreRow
                key={`${repoId}\0${graph.filter}\0${graph.depth}\0${graph.revset ?? ''}`}
                shown={graph.commits.length}
              />
            )}
            {graph.commits.length === 0 && (
              <div className="muted padded" role="none">
                No changes match this filter.
              </div>
            )}
          </div>
        ) : (
          <EmptyState
            status={state.status}
            repos={state.repos}
            activeRepoId={state.activeRepoId}
            error={state.error}
            busy={state.busy}
          />
        )}
        <CommitHover
          commitsById={commitsById}
          settings={state.settings}
          refreshError={graph?.forge?.refreshError}
        />
        {describing && (
          <DescribeDialog
            key={describing.commitId}
            heading={`Describe ${title(describing.description) || describing.commitId.slice(0, 8)}`}
            commitId={describing.commitId}
            initial={describing.description}
            canStartNew={describing.isWorkingCopy}
            suggesters={suggesters}
            suggestionReply={suggestionReply}
            onCancel={() => setDescribing(null)}
            onSave={(message, startNew) => {
              postMessage({
                type: 'describe',
                commitId: describing.commitId,
                changeId: describing.changeId,
                message,
                startNew,
              })
              setDescribing(null)
            }}
          />
        )}
      </div>
    </FileIconThemeContext.Provider>
  )
}
