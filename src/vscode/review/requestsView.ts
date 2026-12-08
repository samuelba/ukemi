import * as vscode from 'vscode'
import { z } from 'zod'
import type { CommandEnv, Handler } from '../../app/commands/context'
import { checkOutRequest } from '../../app/requestCheckout'
import { LISTED_REQUESTS } from '../../forge/requestLimit'
import type { OpenRequest, RequestList } from '../../forge/types'
import { errorMessage } from '../../util/logger'
import { RequestOverviewPanels, type RequestRef } from './requestOverviewPanel'

export const REQUESTS_VIEW = 'ukemi.requests'
// Why the view shows no lists; the view's welcome text says what to do.
const STATE_CONTEXT = 'ukemi.requests.state'
// Lists older than this are read again when the view shows.
const STALE_MS = 5 * 60_000

const LISTS: ReadonlyArray<{ list: RequestList; label: string; icon: string; open: boolean }> = [
  { list: 'reviewing', label: 'Review requested', icon: 'eye', open: true },
  { list: 'assigned', label: 'Assigned to me', icon: 'person', open: false },
  { list: 'authored', label: 'Opened by me', icon: 'account', open: false },
]

export interface ReviewedRequest {
  root: string
  number: number
}

export interface RequestsSource {
  readonly onDidChange: vscode.Event<void>
  reviewedRequest(): ReviewedRequest | null
}

type ListNode = {
  kind: 'list'
  root: string
  list: RequestList
  label: string
  icon: string
  open: boolean
}
type RequestItemNode = { kind: 'request'; list: RequestList; root: string; request: OpenRequest }
type MessageNode = { kind: 'message'; key: string; text: string }
type RequestNode = ListNode | RequestItemNode | MessageNode
type ViewState = 'ready' | 'noRepository' | 'noForge' | 'signedOut' | 'cannotList'

const refSchema = z.object({ root: z.string(), number: z.number(), title: z.string() })

function isRequestNode(node: unknown): node is RequestItemNode {
  return !!node && typeof node === 'object' && 'kind' in node && node.kind === 'request'
}

function refOf(node: unknown): RequestRef | null {
  if (isRequestNode(node)) {
    return { root: node.root, number: node.request.number, title: node.request.title }
  }
  const parsed = refSchema.safeParse(node)
  return parsed.success ? parsed.data : null
}

function message(key: string, text: string): MessageNode {
  return { kind: 'message', key, text }
}

// The open requests of the active repository's forge that concern the signed-in user, in three
// lists. A request opens its overview; its buttons review it or check it out.
export class RequestsView implements vscode.TreeDataProvider<RequestNode>, vscode.Disposable {
  private readonly change = new vscode.EventEmitter<RequestNode | undefined>()
  readonly onDidChangeTreeData = this.change.event
  private readonly tree: vscode.TreeView<RequestNode>
  private readonly disposables: vscode.Disposable[]
  // Each list by repository, read once until a refresh.
  private loaded = new Map<string, Promise<RequestNode[]>>()
  private root: string | null = null
  // When the oldest list in the cache was read.
  private loadedAt = Date.now()
  private readonly overviews: RequestOverviewPanels

  constructor(
    private readonly env: () => CommandEnv,
    private readonly source: RequestsSource,
  ) {
    this.overviews = new RequestOverviewPanels(env)
    this.tree = vscode.window.createTreeView(REQUESTS_VIEW, { treeDataProvider: this })
    this.disposables = [
      this.tree,
      this.change,
      this.overviews,
      vscode.authentication.onDidChangeSessions((event) => {
        if (event.provider.id.startsWith('github')) {
          this.refresh()
        }
      }),
      env().registry.onDidChange(() => {
        if ((this.env().registry.activeModel?.root ?? null) !== this.root) {
          this.refresh()
        }
      }),
      source.onDidChange(() => this.change.fire(undefined)),
      this.tree.onDidChangeVisibility(({ visible }) => {
        if (visible && Date.now() - this.loadedAt > STALE_MS) {
          this.refresh()
        }
      }),
    ]
  }

  commands(): Record<string, Handler> {
    return {
      'ukemi.requests.refresh': () => this.refresh(),
      'ukemi.requests.signIn': async () => {
        await vscode.commands.executeCommand('ukemi.forge.signIn')
        this.refresh()
      },
      'ukemi.requests.review': (node) => this.review(node, false),
      'ukemi.requests.checkOut': (node) => this.review(node, true),
      'ukemi.requests.openOverview': (node) => this.openOverview(node),
      'ukemi.requests.openOnForge': async (node) => {
        if (isRequestNode(node)) {
          await this.env().ui.openExternal(node.request.url)
        }
      },
    }
  }

  private refresh(): void {
    this.loaded = new Map()
    this.change.fire(undefined)
  }

  async getChildren(node?: RequestNode): Promise<RequestNode[]> {
    if (!node) {
      return this.lists()
    }
    if (node.kind !== 'list') {
      return []
    }
    const key = `${node.root}\n${node.list}`
    let requests = this.loaded.get(key)
    if (!requests) {
      if (this.loaded.size === 0) {
        this.loadedAt = Date.now()
      }
      requests = this.load(node.root, node.list)
      this.loaded.set(key, requests)
    }
    return requests
  }

  private async lists(): Promise<RequestNode[]> {
    const model = this.env().registry.activeModel
    this.root = model?.root ?? null
    const state = model ? await this.stateOf(model.root) : 'noRepository'
    void vscode.commands.executeCommand('setContext', STATE_CONTEXT, state)
    return model && state === 'ready'
      ? LISTS.map((list) => ({ kind: 'list', root: model.root, ...list }))
      : []
  }

  private async stateOf(root: string): Promise<ViewState> {
    const env = this.env()
    const model = env.registry.modelFor(root)
    if (!model) {
      return 'noRepository'
    }
    if (!(await env.forge.target(model).catch(() => null))) {
      return 'noForge'
    }
    const client = await env.forge.client(model, false).catch(() => null)
    if (!client) {
      return 'signedOut'
    }
    return client.listMyRequests ? 'ready' : 'cannotList'
  }

  private async load(root: string, list: RequestList): Promise<RequestNode[]> {
    const env = this.env()
    const model = env.registry.modelFor(root)
    const client = model ? await env.forge.client(model, false).catch(() => null) : null
    if (!model || !client?.listMyRequests) {
      return []
    }
    try {
      const requests = await client.listMyRequests(list, LISTED_REQUESTS)
      return requests.length > 0
        ? requests.map((request) => ({ kind: 'request', list, root: model.root, request }))
        : [message(list, 'No requests.')]
    } catch (error: unknown) {
      return [message(list, `Could not load: ${errorMessage(error)}`)]
    }
  }

  getTreeItem(node: RequestNode): vscode.TreeItem {
    if (node.kind === 'list') {
      const item = new vscode.TreeItem(
        node.label,
        node.open
          ? vscode.TreeItemCollapsibleState.Expanded
          : vscode.TreeItemCollapsibleState.Collapsed,
      )
      item.id = `list:${node.list}`
      item.iconPath = new vscode.ThemeIcon(node.icon)
      return item
    }
    if (node.kind === 'message') {
      const item = new vscode.TreeItem(node.text)
      item.id = `message:${node.key}`
      return item
    }
    return this.requestItem(node)
  }

  private requestItem(node: RequestItemNode): vscode.TreeItem {
    const { request, root } = node
    const reviewed = this.source.reviewedRequest()
    const isReviewed = reviewed?.root === root && reviewed.number === request.number
    const item = new vscode.TreeItem(`#${request.number} ${request.title}`)
    item.id = `request:${node.list}:${request.number}`
    item.description = [
      ...(isReviewed ? ['reviewing'] : []),
      ...(request.isDraft ? ['draft'] : []),
      ...(request.author ? [request.author] : []),
    ].join(' · ')
    const origin = [
      `by ${request.author ?? 'unknown'}`,
      ...(request.isDraft ? ['draft'] : []),
      ...(request.isFork ? ['from a fork'] : []),
    ].join(' · ')
    item.tooltip = new vscode.MarkdownString(
      [
        `**#${request.number} ${request.title}**`,
        origin,
        `\`${request.headBranch}\` → \`${request.baseBranch}\``,
      ].join('\n\n'),
    )
    item.iconPath = new vscode.ThemeIcon(
      isReviewed ? 'eye' : request.isDraft ? 'git-pull-request-draft' : 'git-pull-request',
    )
    item.contextValue = isReviewed ? 'request.reviewed' : 'request'
    item.command = {
      command: 'ukemi.requests.openOverview',
      title: 'Show Overview',
      arguments: [{ root, number: request.number, title: request.title }],
    }
    return item
  }

  private async review(node: unknown, moveWorkingCopy: boolean): Promise<void> {
    const ref = refOf(node)
    const env = this.env()
    const model = ref ? env.registry.modelFor(ref.root) : null
    if (ref && model) {
      await checkOutRequest(env, model, { number: ref.number, moveWorkingCopy })
    }
  }

  private async openOverview(node: unknown): Promise<void> {
    const ref = refOf(node)
    if (ref) {
      await this.overviews.open(ref)
    }
  }

  dispose(): void {
    this.disposables.forEach((disposable) => disposable.dispose())
  }
}
