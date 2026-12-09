import { existsSync } from 'node:fs'
import { join } from 'node:path'
import type {
  AnnotatedLine,
  BookmarkTracking,
  ChangedFile,
  Commit,
  EvolutionEntry,
  Operation,
  Remote,
  Workspace,
} from '../../shared/model'
import { errorMessage } from '../util/logger'
import { SerialQueue } from '../util/serialQueue'
import {
  parseAnnotation,
  parseBookmarks,
  isVersionAtLeast,
  parseCommitIds,
  parseDiffFiles,
  parseElidedHeads,
  parseEvolution,
  parseFiles,
  parseLog,
  parseOperations,
  parseRemotes,
  parseTracking,
  parseWorkspaces,
  type JjVersion,
} from './parse'
import { bookmarkRevision, commitSetRevset, exactBookmark, rootFileset } from './revsets'
import {
  branchFlags,
  fetchArgLists,
  NO_REQUEST_REMOTES,
  remoteFlags,
  type RequestRemoteHeads,
} from './fetchPlan'
import {
  FIX_TIMEOUT_MS,
  JjRunner,
  NETWORK_TIMEOUT_MS,
  type RunOptions,
  type RunResult,
} from './runner'
import { jjString } from './templates'
import {
  ANNOTATE_TEMPLATE,
  BOOKMARK_LIST_GRAPH_TEMPLATE,
  BOOKMARK_LIST_TEMPLATE,
  BOOKMARK_TRACKING_TEMPLATE,
  COMMIT_ID_TEMPLATE,
  DIFF_FILES_TEMPLATE,
  elidedHeadsTemplate,
  EVOLOG_TEMPLATE,
  FILES_STATS_TEMPLATE,
  FILES_TEMPLATE,
  LOG_TEMPLATE,
  OP_LOG_TEMPLATE,
  PUSHED_BOOKMARK_TEMPLATE,
  TRUNK_TEMPLATE,
  WORKSPACE_TEMPLATE,
} from './templates'

export const MAX_LOG_ENTRIES = 2000
// The graph loads this many commits at first, and this many more each time it reaches the end.
export const GRAPH_PAGE_SIZE = 500
export const MAX_EVOLUTION_ENTRIES = 200
// The first jj whose templates can evaluate a revset, which elidedHeads needs.
export const TEMPLATE_REVSET_VERSION: JjVersion = { major: 0, minor: 47, patch: 0 }

export interface LogPage {
  commits: Commit[]
  isTruncated: boolean
}
export const MAX_FILE_HISTORY_ENTRIES = 500

export type SplitDirection = 'below' | 'above'
export type RebaseMode = 'source' | 'revision' | 'branch'
export type Placement = 'onto' | 'after' | 'before'

// A change to a commit's metadata that leaves its content alone. `author` is `Name <email>`.
export type MetaEdit =
  | { kind: 'resetAuthor' }
  | { kind: 'author'; author: string }
  | { kind: 'authorNow' }
  | { kind: 'newChangeId' }

function metaEditFlag(edit: MetaEdit): string {
  switch (edit.kind) {
    case 'resetAuthor':
      return '--update-author'
    case 'author':
      return `--author=${edit.author}`
    case 'authorNow':
      return '--update-author-timestamp'
    case 'newChangeId':
      return '--update-change-id'
  }
}

export interface TrunkRef {
  commitId: string | null
  bookmark: string | null
}

const PLACEMENT_FLAGS: Record<Placement, string> = {
  onto: '--onto',
  after: '--insert-after',
  before: '--insert-before',
}

const REBASE_MODE_FLAGS: Record<RebaseMode, string> = {
  source: '-s',
  revision: '-r',
  branch: '-b',
}

export class JjRepo {
  private readonly mutations = new SerialQueue()
  // Fetch and push can take minutes, so they queue apart from the mutations. They run with
  // --ignore-working-copy: a fetch without it fails with "Concurrent checkout" when another
  // command moves the working copy meanwhile.
  private readonly network = new SerialQueue()

  // Reads see the repository as of `operationId`; see atOperation. `requestRemotes` names the
  // remotes Ukemi added for requests, which a plain fetch limits to their heads.
  private readonly operationId: string | null
  private readonly requestRemotes: () => Promise<RequestRemoteHeads>

  constructor(
    readonly root: string,
    private readonly runner: JjRunner,
    options: {
      operationId?: string | null
      requestRemotes?: () => Promise<RequestRemoteHeads>
    } = {},
  ) {
    this.operationId = options.operationId ?? null
    this.requestRemotes = options.requestRemotes ?? (async () => NO_REQUEST_REMOTES)
  }

  // A view for reads that must agree with each other, like the parallel reads of one refresh:
  // without it, a command that lands between them gives some reads the new state and others the
  // old one. It cannot run commands.
  atOperation(operationId: string): JjRepo {
    return new JjRepo(this.root, this.runner, {
      operationId,
      requestRemotes: this.requestRemotes,
    })
  }

  get isColocated(): boolean {
    return existsSync(join(this.root, '.git'))
  }

  get hasPendingMutations(): boolean {
    return this.mutations.size > 0 || this.network.size > 0
  }

  private read(args: readonly string[]): Promise<RunResult> {
    const pinned = this.operationId === null ? args : [...args, `--at-op=${this.operationId}`]
    return this.runner.run({ cwd: this.root, args: pinned, ignoreWorkingCopy: true })
  }

  private mutate(
    args: readonly string[],
    options: Pick<
      RunOptions,
      'stdin' | 'timeoutMs' | 'env' | 'background' | 'expectedWarning'
    > = {},
  ) {
    if (this.operationId !== null) {
      throw new Error('jj commands cannot run at an old operation')
    }
    return this.mutations.run(() => this.runner.run({ cwd: this.root, args, ...options }))
  }

  // Why jj cannot evaluate the revset, or null when it can.
  async revsetError(revset: string): Promise<string | null> {
    try {
      await this.read(['log', '--no-graph', '--limit=1', '-r', revset, '-T', '""'])
      return null
    } catch (error: unknown) {
      return error instanceof Error ? error.message : String(error)
    }
  }

  snapshot(): Promise<RunResult> {
    return this.mutate(['util', 'snapshot'], { background: true })
  }

  async log(revset: string, limit = MAX_LOG_ENTRIES): Promise<Commit[]> {
    const { stdout } = await this.read([
      'log',
      '--no-graph',
      `--limit=${limit}`,
      '-r',
      revset,
      '-T',
      LOG_TEMPLATE,
    ])
    return parseLog(stdout)
  }

  // The first `limit` commits of the revset. One more is asked for, so a revset that holds more
  // says so instead of ending silently at the limit.
  async logPage(revset: string, limit: number): Promise<LogPage> {
    const commits = await this.log(revset, limit + 1)
    return { commits: commits.slice(0, limit), isTruncated: commits.length > limit }
  }

  async commitIds(revset: string): Promise<string[]> {
    const { stdout } = await this.read([
      'log',
      '--no-graph',
      '-r',
      revset,
      '-T',
      COMMIT_ID_TEMPLATE,
    ])
    return parseCommitIds(stdout)
  }

  // Whether elidedHeads works with this jj.
  async canBatchElisionLookups(): Promise<boolean> {
    const version = await this.runner.version()
    return version !== null && isVersionAtLeast(version, TEMPLATE_REVSET_VERSION)
  }

  // heads(::parent & (target)) for each parent, from one jj process instead of one each. A
  // parent missing from the result was not answered. Needs TEMPLATE_REVSET_VERSION.
  async elidedHeads(parentIds: readonly string[], target: string): Promise<Map<string, string[]>> {
    const { stdout } = await this.read([
      'log',
      '--no-graph',
      '-r',
      commitSetRevset(parentIds),
      '-T',
      elidedHeadsTemplate(target),
    ])
    return parseElidedHeads(stdout)
  }

  async files(commitId: string, withStats = false): Promise<ChangedFile[]> {
    const template = withStats ? FILES_STATS_TEMPLATE : FILES_TEMPLATE
    const { stdout } = await this.read(['log', '--no-graph', '-r', commitId, '-T', template])
    return parseFiles(stdout)
  }

  async evolution(revision: string): Promise<EvolutionEntry[]> {
    const { stdout } = await this.read([
      'evolog',
      '--no-graph',
      `--limit=${MAX_EVOLUTION_ENTRIES}`,
      '-r',
      revision,
      '-T',
      EVOLOG_TEMPLATE,
    ])
    return parseEvolution(stdout)
  }

  async diffFiles(fromCommitId: string, toCommitId: string): Promise<ChangedFile[]> {
    const { stdout } = await this.read([
      'diff',
      '--from',
      fromCommitId,
      '--to',
      toCommitId,
      '-T',
      DIFF_FILES_TEMPLATE,
    ])
    return parseDiffFiles(stdout)
  }

  async interdiff(fromCommitId: string, toCommitId: string): Promise<string> {
    const { stdout } = await this.read([
      'interdiff',
      '--from',
      fromCommitId,
      '--to',
      toCommitId,
      '--git',
    ])
    return stdout
  }

  async diffGitRange(fromCommitId: string, toCommitId: string): Promise<string> {
    const { stdout } = await this.read([
      'diff',
      '--from',
      fromCommitId,
      '--to',
      toCommitId,
      '--git',
    ])
    return stdout
  }

  // What one change does, as a git patch.
  async diffGit(commitId: string): Promise<string> {
    const { stdout } = await this.read(['diff', '-r', commitId, '--git'])
    return stdout
  }

  async diffStat(commitId: string): Promise<string> {
    const { stdout } = await this.read(['diff', '-r', commitId, '--stat'])
    return stdout
  }

  // The descriptions of the nearest ancestors, newest first, without empty ones.
  async ancestorDescriptions(commitId: string, limit: number): Promise<string[]> {
    const { stdout } = await this.read([
      'log',
      '--no-graph',
      '-r',
      `::${commitId}- ~ root()`,
      `--limit=${limit}`,
      '-T',
      'description ++ "\\0"',
    ])
    return stdout
      .split('\0')
      .map((description) => description.trim())
      .filter((description) => description !== '')
  }

  async workspaces(): Promise<Workspace[]> {
    const { stdout } = await this.read(['workspace', 'list', '-T', WORKSPACE_TEMPLATE])
    return parseWorkspaces(stdout)
  }

  async remotes(): Promise<Remote[]> {
    const { stdout } = await this.read(['git', 'remote', 'list'])
    return parseRemotes(stdout)
  }

  async bookmarkNames(revset: string): Promise<string[]> {
    const { stdout } = await this.read([
      'log',
      '--no-graph',
      '-r',
      revset,
      '-T',
      'local_bookmarks.map(|b| b.name() ++ "\\n").join("")',
    ])
    return stdout.split('\n').filter((line) => line.length > 0)
  }

  async bookmarkList(options: { withTrunk?: boolean } = {}) {
    const template =
      options.withTrunk === false ? BOOKMARK_LIST_GRAPH_TEMPLATE : BOOKMARK_LIST_TEMPLATE
    const { stdout } = await this.read(['bookmark', 'list', '--all-remotes', '-T', template])
    return parseBookmarks(stdout)
  }

  // The remote refs of the bookmarks that point into the revset.
  async bookmarkTracking(revset: string): Promise<BookmarkTracking[]> {
    const { stdout } = await this.read([
      'bookmark',
      'list',
      '--all-remotes',
      '-r',
      revset,
      '-T',
      BOOKMARK_TRACKING_TEMPLATE,
    ])
    return parseTracking(stdout)
  }

  async pushedBookmarkNames(): Promise<Set<string>> {
    const { stdout } = await this.read([
      'bookmark',
      'list',
      '--all-remotes',
      '-T',
      PUSHED_BOOKMARK_TEMPLATE,
    ])
    return new Set(stdout.split('\n').filter((line) => line.length > 0))
  }

  // The local bookmarks, split by whether a remote has a branch of that name yet.
  async localBookmarks(): Promise<{ published: string[]; unpublished: string[] }> {
    const [rows, pushed] = await Promise.all([this.bookmarkList(), this.pushedBookmarkNames()])
    const local = rows.filter((row) => row.remote === null && row.present).map((row) => row.name)
    return {
      published: local.filter((name) => pushed.has(name)),
      unpublished: local.filter((name) => !pushed.has(name)),
    }
  }

  // The change that last touched each line of the file, as of the revision.
  async annotate(revision: string, path: string): Promise<AnnotatedLine[]> {
    const { stdout } = await this.read([
      'file',
      'annotate',
      '-r',
      revision,
      '-T',
      ANNOTATE_TEMPLATE,
      '--',
      path,
    ])
    return parseAnnotation(stdout)
  }

  // The changes that touched the file, newest first. jj does not follow renames.
  fileHistory(path: string, limit = MAX_FILE_HISTORY_ENTRIES): Promise<Commit[]> {
    return this.log(`files(${rootFileset(path)})`, limit)
  }

  async operations(limit: number): Promise<Operation[]> {
    const { stdout } = await this.read([
      'op',
      'log',
      '--no-graph',
      `--limit=${limit}`,
      '-T',
      OP_LOG_TEMPLATE,
    ])
    return parseOperations(stdout)
  }

  async trunk(): Promise<TrunkRef> {
    const { stdout } = await this.read([
      'log',
      '--no-graph',
      '-r',
      'present(trunk())',
      '-T',
      TRUNK_TEMPLATE,
    ])
    return parseTrunk(stdout)
  }

  async trunkBookmark(): Promise<string | null> {
    return (await this.trunk()).bookmark
  }

  fileContent(commitId: string, path: string): Promise<Buffer> {
    return this.runner.runBytes({
      cwd: this.root,
      args: ['file', 'show', '-r', commitId, rootFileset(path)],
    })
  }

  newChange(parents: readonly string[], options: { insertBefore?: boolean } = {}) {
    if (options.insertBefore) {
      return this.mutate(['new', '--no-edit', ...parents.flatMap((p) => ['-B', p])])
    }
    return this.mutate(['new', ...parents])
  }

  edit(commitId: string, options: { ignoreImmutable?: boolean } = {}) {
    return this.mutate([
      'edit',
      commitId,
      ...(options.ignoreImmutable ? ['--ignore-immutable'] : []),
    ])
  }

  describe(commitId: string, message: string) {
    return this.mutate(['describe', commitId, '--stdin'], { stdin: message })
  }

  metaedit(revision: string, edit: MetaEdit) {
    return this.mutate(['metaedit', metaEditFlag(edit), '-r', revision])
  }

  squashIntoParent(commitId: string, message: string) {
    return this.mutate(['squash', '-r', commitId, `--message=${message}`])
  }

  squashInto(fromRevision: string, intoRevision: string, message: string) {
    return this.mutate([
      'squash',
      '--from',
      fromRevision,
      '--into',
      intoRevision,
      `--message=${message}`,
    ])
  }

  // Moves each hunk into the closest mutable ancestor that last changed those lines. jj leaves
  // hunks it cannot place where they are, and says "Nothing changed." when it places none.
  absorb(fromRevision: string, paths: readonly string[] = []) {
    return this.mutate(['absorb', '--from', fromRevision, ...paths.map(rootFileset)])
  }

  moveFiles(fromCommitId: string, intoCommitId: string, paths: readonly string[]) {
    return this.mutate([
      'squash',
      '--from',
      fromCommitId,
      '--into',
      intoCommitId,
      '--use-destination-message',
      ...paths.map(rootFileset),
    ])
  }

  // One queue entry, so no other command runs between the steps. The target is followed by its
  // commit id, since its change id can name several commits when the change is divergent.
  copyFiles(fromCommitId: string, intoCommitId: string, paths: readonly string[]) {
    return this.mutations.run(async () => {
      const [target] = await this.log(intoCommitId, 1)
      if (!target) {
        throw new Error(`Target change ${intoCommitId} not found`)
      }
      const restored = await this.rewriting(target, () =>
        this.restoreNow(fromCommitId, target.commitId, paths),
      )
      if (await this.diffHasAnyPath(restored, paths)) {
        return
      }
      const [after] = await this.log(restored, 1)
      // An empty descendant already has the source content, so restore is a no-op.
      // Move it beside the source, then the same restore becomes a real change.
      if (after?.isEmpty && (await this.isProperDescendant(restored, fromCommitId))) {
        const moved = await this.rewriting(after, () =>
          this.runNow([
            'rebase',
            REBASE_MODE_FLAGS.revision,
            restored,
            PLACEMENT_FLAGS.onto,
            `parents(${fromCommitId})`,
          ]),
        )
        await this.restoreNow(fromCommitId, moved, paths)
        return
      }
      throw new Error('Target already contains this file content')
    })
  }

  // Runs a command that rewrites `commit` and returns the commit id the change has afterwards.
  private async rewriting(
    commit: { commitId: string; changeId: string },
    run: () => Promise<unknown>,
  ): Promise<string> {
    const revset = `change_id(${commit.changeId})`
    const before = new Set(await this.commitIds(revset))
    await run()
    const after = await this.commitIds(revset)
    const rewritten = after.find((id) => !before.has(id))
    if (rewritten) {
      return rewritten
    }
    if (after.includes(commit.commitId)) {
      return commit.commitId
    }
    throw new Error(`Change ${commit.changeId} not found after the command`)
  }

  // Runs a mutation inside a queue entry that is already running.
  private runNow(args: readonly string[]) {
    return this.runner.run({ cwd: this.root, args })
  }

  private restoreNow(fromCommitId: string, intoCommitId: string, paths: readonly string[]) {
    return this.runNow([
      'restore',
      '--from',
      fromCommitId,
      '--into',
      intoCommitId,
      ...paths.map(rootFileset),
    ])
  }

  private async diffHasAnyPath(commitId: string, paths: readonly string[]) {
    const files = await this.files(commitId)
    return paths.some((path) =>
      files.some((file) => file.path === path || file.sourcePath === path),
    )
  }

  private async isProperDescendant(commitId: string, ancestorId: string) {
    const found = await this.log(`(${commitId} & descendants(${ancestorId})) ~ ${ancestorId}`, 1)
    return found.length > 0
  }

  splitFiles(commitId: string, paths: readonly string[], direction: SplitDirection) {
    return this.mutate([
      'split',
      '-r',
      commitId,
      '--message=',
      ...(direction === 'above' ? ['-A', commitId] : []),
      ...paths.map(rootFileset),
    ])
  }

  splitWithTool(commitId: string, toolConfig: readonly string[], message: string) {
    return this.mutate([
      ...toolConfig,
      'split',
      '-r',
      commitId,
      '--tool=ukemi-split',
      `--message=${message}`,
    ])
  }

  // Runs the configured diff tool on the commit's diff. For a merge, jj diffs against the merge
  // of the parents.
  async diffWithTool(commitId: string, paths: readonly string[], toolConfig: readonly string[]) {
    await this.read([
      ...toolConfig,
      'diff',
      '-r',
      commitId,
      '--tool=ukemi-split',
      ...paths.map(rootFileset),
    ])
  }

  // Rewrites the files in place. `--from root()` puts each file in `$right` even when it equals
  // the merge of the parents, as a conflicted file in a merge commit does, which `-r` would skip.
  writeFilesWithTool(commitId: string, paths: readonly string[], toolConfig: readonly string[]) {
    return this.mutate([
      ...toolConfig,
      'diffedit',
      '--from',
      'root()',
      '--to',
      commitId,
      '--tool=ukemi-split',
      ...paths.map(rootFileset),
    ])
  }

  // `:ours` takes side #1 and `:theirs` side #2. jj refuses conflicts with more than two sides.
  resolveWithBuiltin(commitId: string, path: string, tool: ':ours' | ':theirs') {
    return this.mutate(['resolve', '-r', commitId, `--tool=${tool}`, rootFileset(path)])
  }

  abandon(revset: string) {
    return this.mutate(['abandon', revset])
  }

  duplicate(revset: string, destination?: string, placement: Placement = 'onto') {
    return this.mutate([
      'duplicate',
      revset,
      ...(destination ? [PLACEMENT_FLAGS[placement], destination] : []),
    ])
  }

  // Inserts copies between two changes, which rebases `before` and its descendants onto them.
  duplicateBetween(revset: string, after: string, before: string) {
    return this.mutate(['duplicate', revset, '--insert-after', after, '--insert-before', before])
  }

  revert(commitId: string) {
    return this.mutate(['revert', '-r', commitId, '--onto', '@'])
  }

  rebase(source: string, destination: string, mode: RebaseMode, placement: Placement = 'onto') {
    return this.mutate([
      'rebase',
      REBASE_MODE_FLAGS[mode],
      source,
      PLACEMENT_FLAGS[placement],
      destination,
    ])
  }

  // Inserts the source between two changes, which rebases `before` onto it.
  rebaseBetween(source: string, mode: RebaseMode, after: string, before: string) {
    return this.mutate([
      'rebase',
      REBASE_MODE_FLAGS[mode],
      source,
      '--insert-after',
      after,
      '--insert-before',
      before,
    ])
  }

  restoreFiles(commitId: string, paths: readonly string[]) {
    return this.mutate(['restore', '--changes-in', commitId, ...paths.map(rootFileset)])
  }

  restoreVersion(fromCommitId: string, intoCommitId: string) {
    return this.mutate(['restore', '--from', fromCommitId, '--into', intoCommitId])
  }

  // `x` sets the executable bit and `n` clears it. jj also does this on Windows.
  chmod(revision: string, mode: 'x' | 'n', paths: readonly string[]) {
    return this.mutate(['file', 'chmod', mode, '-r', revision, ...paths.map(rootFileset)])
  }

  // The revset `jj log` shows by default, from the user's and the repository's jj config. Recent
  // jj answers `builtin_log()`, an alias jj itself resolves. Null when the key is empty.
  async logRevset(): Promise<string | null> {
    const { stdout } = await this.read(['config', 'get', 'revsets.log'])
    const revset = stdout.trim()
    return revset === '' ? null : revset
  }

  // jj only warns, on stderr, when no key matches, so empty output means no tools.
  async hasFixTools(): Promise<boolean> {
    const { stdout } = await this.read(['config', 'list', 'fix.tools'])
    return stdout.trim().length > 0
  }

  // Runs the configured fix tools on the change's files and on the same files in its descendants.
  fix(source: string) {
    return this.mutate(['fix', '-s', source], { timeoutMs: FIX_TIMEOUT_MS })
  }

  untrackFiles(paths: readonly string[]) {
    return this.mutate(['file', 'untrack', ...paths.map(rootFileset)])
  }

  // jj before 0.48 refuses a backwards move without --allow-backwards; 0.48 ignores the flag and
  // warns about the move instead.
  setBookmark(name: string, commitId: string) {
    return this.mutate(['bookmark', 'set', jjString(name), '-r', commitId, '--allow-backwards'], {
      expectedWarning: /^Moving bookmarks backwards or sideways/,
    })
  }

  advanceBookmark(commitId: string) {
    return this.mutate(['bookmark', 'advance', '--to', commitId])
  }

  deleteBookmark(name: string) {
    return this.mutate(['bookmark', 'delete', exactBookmark(name)])
  }

  forgetBookmark(name: string) {
    return this.mutate(['bookmark', 'forget', exactBookmark(name)])
  }

  forgetCleanupBookmark(name: string) {
    return this.mutate(['bookmark', 'forget', exactBookmark(name)])
  }

  trackBookmark(name: string, remote: string) {
    return this.mutate(['bookmark', 'track', bookmarkRevision(name, remote)])
  }

  untrackBookmark(name: string, remote: string) {
    return this.mutate(['bookmark', 'untrack', bookmarkRevision(name, remote)])
  }

  renameBookmark(oldName: string, newName: string) {
    return this.mutate(['bookmark', 'rename', jjString(oldName), jjString(newName)])
  }

  // A clone made with `-b` limits plain fetches to those bookmarks, so branches can be named here.
  fetch(options: { interactive?: boolean; branches?: readonly string[]; remote?: string } = {}) {
    const env = options.interactive === false ? { UKEMI_ASKPASS_INTERACTIVE: '0' } : undefined
    const background = options.interactive === false
    const run = (args: readonly string[]) => this.runNetworkNow(args, { env, background })
    const branches = options.branches ?? []
    if (branches.length > 0 || options.remote) {
      const remotes = options.remote ? remoteFlags([options.remote]) : []
      return this.network.run(() => run(['git', 'fetch', ...remotes, ...branchFlags(branches)]))
    }
    return this.network.run(async () => {
      const [remotes, requestRemotes] = await Promise.all([this.remotes(), this.requestRemotes()])
      const lists = fetchArgLists(
        remotes.map((remote) => remote.name),
        requestRemotes,
      )
      // A fork that went away must not keep the other remotes from fetching.
      const results = []
      const errors: unknown[] = []
      for (const args of lists) {
        try {
          results.push(await run(args))
        } catch (error: unknown) {
          errors.push(error)
        }
      }
      if (errors.length > 1) {
        throw new Error(errors.map((error) => errorMessage(error)).join('\n'), {
          cause: errors[0],
        })
      }
      if (errors.length === 1) {
        throw errors[0]
      }
      return results[results.length - 1]
    })
  }

  addRemote(name: string, url: string) {
    return this.mutate(['git', 'remote', 'add', name, url])
  }

  removeRemote(name: string) {
    return this.mutate(['git', 'remote', 'remove', name])
  }

  // The snapshot runs once the push's turn comes, so edits made while it waited are pushed too.
  push(bookmarks?: string | readonly string[]) {
    const names = typeof bookmarks === 'string' ? [bookmarks] : (bookmarks ?? [])
    return this.network.run(async () => {
      await this.snapshot()
      const targets = names.length > 0 ? names : await this.localBookmarkNames()
      return this.runNetworkNow(pushArgs(targets))
    })
  }

  private async localBookmarkNames(): Promise<string[]> {
    return (await this.bookmarkList())
      .filter((row) => row.remote === null && row.present)
      .map((row) => row.name)
  }

  // Passes the flag itself: the runner's ignoreWorkingCopy option also hides warnings.
  private runNetworkNow(
    args: readonly string[],
    options: Pick<RunOptions, 'env' | 'background'> = {},
  ) {
    if (this.operationId !== null) {
      throw new Error('jj commands cannot run at an old operation')
    }
    return this.runner.run({
      cwd: this.root,
      args: ['--ignore-working-copy', ...args],
      timeoutMs: NETWORK_TIMEOUT_MS,
      ...options,
    })
  }

  undo() {
    return this.mutate(['undo'])
  }

  redo() {
    return this.mutate(['redo'])
  }

  // Sets the repository back to how it was after the operation, as a new operation.
  async restoreOperation(id: string) {
    return this.mutate(['op', 'restore', operationId(id)])
  }

  // Applies the inverse of one operation and keeps the later ones.
  async revertOperation(id: string) {
    return this.mutate(['op', 'revert', operationId(id)])
  }

  // `colocate` passes --colocate or --no-colocate. Undefined leaves the choice to jj.
  addWorkspace(path: string, name: string, revision: string, colocate?: boolean) {
    const flag = colocate === undefined ? [] : [colocate ? '--colocate' : '--no-colocate']
    return this.mutate(['workspace', 'add', '--name', name, '-r', revision, ...flag, path])
  }

  forgetWorkspace(name: string) {
    return this.mutate(['workspace', 'forget', name])
  }

  newChangeInWorkspace(workspaceRoot: string) {
    return this.mutations.run(() => this.runner.run({ cwd: workspaceRoot, args: ['new'] }))
  }

  snapshotWorkspace(workspaceRoot: string): Promise<void> {
    return this.mutations.run(async () => {
      const background = { cwd: workspaceRoot, background: true }
      await this.runner.run({ ...background, args: ['workspace', 'update-stale'] })
      await this.runner.run({ ...background, args: ['status'] })
    })
  }
}

function pushArgs(names: readonly string[]): readonly string[] {
  const targets =
    names.length > 0 ? names.flatMap((name) => ['--bookmark', exactBookmark(name)]) : ['--tracked']
  return ['git', 'push', ...targets]
}

function parseTrunk(stdout: string): TrunkRef {
  const lines = stdout.split('\n')
  const commitId = lines[0]?.trim() ?? ''
  const bookmark = lines
    .slice(1)
    .map((line) => line.trim())
    .find((line) => line.length > 0)
  return {
    commitId: commitId.length > 0 ? commitId : null,
    bookmark: bookmark ?? null,
  }
}

// An operation id is hex. Anything else would be read as an operation expression such as `@-`.
function operationId(id: string): string {
  if (!/^[0-9a-f]+$/.test(id)) {
    throw new Error(`not an operation id: ${id}`)
  }
  return id
}
