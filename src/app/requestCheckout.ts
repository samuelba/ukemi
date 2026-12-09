import type { Remote } from '../../shared/model'
import type { ForgeTarget } from '../forge/detect'
import { LISTED_REQUESTS } from '../forge/requestLimit'
import { isSshRemoteUrl, parseRemoteUrl, type RemoteLocation } from '../forge/remoteUrl'
import type { ForgeClient, HeadRepository, OpenRequest, RequestHead } from '../forge/types'
import type { RepoModel } from '../repo/repoModel'
import { readRequestRemotes, recordRemoteRequest } from '../repo/requestRemotes'
import { errorMessage } from '../util/logger'
import type { CommandEnv } from './commands/context'
import { showForgeMissing } from './forgeMissing'
import { fetchRequestHead } from './review/reviewFlow'
import { previousChange, type PreviousChange, type ReviewTarget } from './review/reviewSession'
import { confirm, type PickItem } from './ui'

// Where the request's head comes from: the repository's own remote, a remote of the fork that is
// already there, or a remote of the fork to add.
type CheckoutRemote =
  | { kind: 'main'; name: string }
  // `isRecorded`: Ukemi added it for an earlier request, so this head joins its fetch list.
  | { kind: 'existing'; name: string; url: string; isRecorded: boolean }
  | { kind: 'add'; name: string; url: string }

interface Checkout {
  commitId: string
  previous: PreviousChange | null
  reviewChangeId: string | null
}

interface RequestPick extends PickItem {
  number: number
}

export function sameRepository(url: string, location: RemoteLocation): boolean {
  const parsed = parseRemoteUrl(url)
  return (
    parsed !== null &&
    parsed.host === location.host.toLowerCase() &&
    parsed.projectPath.toLowerCase() === location.projectPath.toLowerCase()
  )
}

export function remoteForRepository(
  remotes: readonly Remote[],
  location: RemoteLocation,
): Remote | undefined {
  return remotes.find((remote) => sameRepository(remote.url, location))
}

export function forkRemoteName(owner: string, remotes: readonly Remote[]): string {
  const base =
    owner
      .toLowerCase()
      .replace(/[^a-z0-9._-]+/g, '-')
      .replace(/^[-.]+|[-.]+$/g, '') || 'fork'
  // jj keeps `git` for the colocated repository.
  const taken = new Set(['git', ...remotes.map((remote) => remote.name)])
  if (!taken.has(base)) {
    return base
  }
  for (let suffix = 2; ; suffix++) {
    const name = `${base}-${suffix}`
    if (!taken.has(name)) {
      return name
    }
  }
}

// git would read a part that starts with `-` as an option of ssh.
function isCloneUrlOf(url: string, repository: HeadRepository, host: string): boolean {
  const isKnownScheme =
    /^(https|ssh):\/\/[^-\s]/i.test(url) || /^[^@/\s-][^@/\s]*@[^:/\s-][^:/\s]*:/.test(url)
  return (
    isKnownScheme &&
    !/\s|@-/.test(url) &&
    sameRepository(url, { host, projectPath: repository.projectPath })
  )
}

// The fork's URL on the same server, with the main remote's protocol when the forge offers it.
export function forkCloneUrl(repository: HeadRepository, preferSsh: boolean, host: string) {
  const candidates = preferSsh
    ? [repository.sshUrl, repository.httpsUrl]
    : [repository.httpsUrl, repository.sshUrl]
  return candidates.find((url) => isCloneUrlOf(url, repository, host)) ?? null
}

function requestNumber(digits: string | undefined): number | null {
  const number = Number(digits)
  return digits && Number.isSafeInteger(number) && number > 0 ? number : null
}

function decodedPath(url: URL): string | null {
  try {
    return decodeURIComponent(url.pathname)
  } catch {
    return null
  }
}

// A request number such as `12` or `#12`, or the request's URL on this forge.
export function parseRequestReference(text: string, target: ForgeTarget): number | null {
  const trimmed = text.trim()
  const plain = /^#?(\d+)$/.exec(trimmed)
  if (plain) {
    return requestNumber(plain[1])
  }
  let url: URL
  try {
    url = new URL(trimmed)
  } catch {
    return null
  }
  if (url.protocol !== 'https:' || url.hostname.toLowerCase() !== target.host.toLowerCase()) {
    return null
  }
  const path = decodedPath(url)?.replace(/^\/+/, '').toLowerCase() ?? ''
  const project = target.projectPath.toLowerCase()
  const match = /^(.+?)\/(?:-\/)?(?:pull|merge_requests)\/(\d+)(?:\/.*)?$/.exec(path)
  return match?.[1] === project ? requestNumber(match[2]) : null
}

function requestDetail(request: OpenRequest): string {
  const parts = [
    request.author ?? 'unknown author',
    `${request.headBranch} → ${request.baseBranch}`,
    ...(request.isFork ? ['fork'] : []),
    ...(request.isDraft ? ['draft'] : []),
  ]
  return parts.join(' · ')
}

async function pickRequest(
  env: CommandEnv,
  client: ForgeClient,
  target: ForgeTarget,
): Promise<number | undefined> {
  let requests: OpenRequest[]
  try {
    requests = await env.ui.progress('Loading open requests', async () =>
      client.listOpenRequests ? client.listOpenRequests(LISTED_REQUESTS) : [],
    )
  } catch (error: unknown) {
    void env.ui.error(`Ukemi: could not load the open requests: ${errorMessage(error)}`)
    return undefined
  }
  const items: RequestPick[] = requests.map((request) => ({
    label: `#${request.number} ${request.title}`,
    description: requestDetail(request),
    number: request.number,
  }))
  const labels = new Set(items.map((item) => item.label))
  const choice = await env.ui.pickOrType(items, {
    title: 'Check out request',
    placeholder: 'Pick an open request, or type its number or URL',
    matchOnDescription: true,
    validate: (value) =>
      labels.has(value) || parseRequestReference(value, target) !== null
        ? null
        : `Type a request number or a request URL of ${target.projectPath}`,
  }).choice
  if (choice === undefined) {
    return undefined
  }
  return typeof choice === 'string'
    ? (parseRequestReference(choice, target) ?? undefined)
    : choice.number
}

const OPEN_IN_BROWSER = 'Open in Browser'

async function chooseRemote(
  env: CommandEnv,
  model: RepoModel,
  target: ForgeTarget,
  head: RequestHead,
): Promise<CheckoutRemote | undefined> {
  if (!head.isFork) {
    return { kind: 'main', name: target.remote }
  }
  const fork = head.headRepository
  if (!fork) {
    const choice = await env.ui.warn(
      `Ukemi: the fork of #${head.number} was deleted, so its branch cannot be fetched. Its diff and comments are still in the browser.`,
      OPEN_IN_BROWSER,
    )
    if (choice === OPEN_IN_BROWSER) {
      await env.ui.openExternal(head.url)
    }
    return undefined
  }
  const [remotes, records] = await Promise.all([
    model.repo.remotes(),
    readRequestRemotes(model.root),
  ])
  const recorded = (name: string) => records.some((record) => record.name === name)
  const existing = remoteForRepository(remotes, {
    host: target.host,
    projectPath: fork.projectPath,
  })
  if (existing) {
    return {
      kind: 'existing',
      name: existing.name,
      url: existing.url,
      isRecorded: recorded(existing.name),
    }
  }
  const mainUrl = remotes.find((remote) => remote.name === target.remote)?.url ?? ''
  const url = forkCloneUrl(fork, isSshRemoteUrl(mainUrl), target.host)
  if (!url) {
    void env.ui.warn(`Ukemi: the fork ${fork.projectPath} is not on ${target.host}.`)
    return undefined
  }
  const name = forkRemoteName(fork.owner, remotes)
  const agreed = await confirm(
    env.ui,
    `Add remote "${name}" to check out #${head.number}?`,
    'Add Remote',
    `#${head.number} comes from the fork ${fork.projectPath}. Ukemi adds ${url} as remote "${name}" and fetches only the request's branch from it. Clean Up removes the remote again.`,
  )
  return agreed ? { kind: 'add', name, url } : undefined
}

async function applyCheckout(
  model: RepoModel,
  target: ForgeTarget,
  head: RequestHead,
  remote: CheckoutRemote,
  moveWorkingCopy: boolean,
): Promise<Checkout> {
  // Recorded first, so a background fetch never sees the new remote unscoped.
  const isRecorded = remote.kind === 'add' || (remote.kind === 'existing' && remote.isRecorded)
  if (isRecorded) {
    await recordRemoteRequest(
      model.root,
      { name: remote.name, url: remote.url },
      { number: head.number, headBranch: head.headBranch },
    )
  }
  if (remote.kind === 'add') {
    await model.repo.addRemote(remote.name, remote.url)
  }
  const commitId = await fetchRequestHead(model.repo, {
    headRemote: remote.name,
    headBranch: head.headBranch,
    baseRemote: target.remote,
    baseBranch: head.baseBranch,
  })
  if (!moveWorkingCopy) {
    return { commitId, previous: null, reviewChangeId: null }
  }
  await model.repo.snapshot()
  const [current] = await model.repo.log('@', 1)
  await model.repo.newChange([commitId])
  const [review] = await model.repo.log('@', 1)
  return {
    commitId,
    previous: current ? previousChange(current) : null,
    reviewChangeId: review?.changeId ?? null,
  }
}

function reviewTarget(
  target: ForgeTarget,
  head: RequestHead,
  remote: CheckoutRemote,
  checkout: Checkout,
): ReviewTarget {
  return {
    number: head.number,
    title: head.title,
    url: head.url,
    headSha: checkout.commitId,
    headBranch: head.headBranch,
    baseBranch: head.baseBranch,
    headRemote: remote.name,
    baseRemote: target.remote,
    previous: checkout.previous,
    reviewChangeId: checkout.reviewChangeId,
  }
}

async function loadHead(
  env: CommandEnv,
  client: ForgeClient,
  number: number,
): Promise<RequestHead | undefined> {
  try {
    return await env.ui.progress(`Loading #${number}`, async () => {
      if (!client.requestHead) {
        throw new Error('this forge cannot look up a request')
      }
      return client.requestHead(number)
    })
  } catch (error: unknown) {
    void env.ui.error(`Ukemi: could not load #${number}: ${errorMessage(error)}`)
    return undefined
  }
}

export interface CheckoutOptions {
  // Asked for when left out.
  number?: number
  // False fetches the request for review and leaves the working copy where it is.
  moveWorkingCopy: boolean
}

// Fetches a request's head and starts a new change on it, then reviews it. A request from a fork
// gets a remote of its own, after the user agrees.
export async function checkOutRequest(
  env: CommandEnv,
  model: RepoModel,
  options: CheckoutOptions = { moveWorkingCopy: true },
): Promise<void> {
  const target = await env.forge.target(model)
  if (!target) {
    await showForgeMissing(model, env)
    return
  }
  const client = await env.forge.client(model, true)
  if (!client) {
    void env.ui.warn('Ukemi: sign in to GitHub or GitLab to check out a request.')
    return
  }
  const number = options.number ?? (await pickRequest(env, client, target))
  if (number === undefined) {
    return
  }
  const head = await loadHead(env, client, number)
  const remote = head ? await chooseRemote(env, model, target, head) : undefined
  if (!head || !remote) {
    return
  }
  const { moveWorkingCopy } = options
  const checkout = await env.operations.run(
    `${moveWorkingCopy ? 'Check out' : 'Fetch'} #${head.number}`,
    model,
    () => applyCheckout(model, target, head, remote, moveWorkingCopy),
  )
  if (checkout === undefined) {
    return
  }
  if (head.headSha && checkout.commitId !== head.headSha) {
    void env.ui.warn(
      `Ukemi: the fetched head of #${head.number} differs from the forge's. The request may have changed meanwhile; fetch again to update it.`,
    )
  } else if (moveWorkingCopy) {
    void env.ui.info(`Ukemi: checked out #${head.number} "${head.title}" in a new change.`)
  }
  await env.workbench.startReview?.(model, reviewTarget(target, head, remote, checkout))
}
