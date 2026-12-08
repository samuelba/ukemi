import { exactBookmark } from './revsets'

// Remotes added to check out requests from forks, with the request heads to fetch from each.
export type RequestRemoteHeads = ReadonlyMap<string, readonly string[]>

export const NO_REQUEST_REMOTES: RequestRemoteHeads = new Map()

// Fetching every branch of every fork would fill the graph with branches nobody asked for, so a
// request remote only fetches its request heads.
export function fetchArgLists(
  remotes: readonly string[],
  requestRemotes: RequestRemoteHeads,
): string[][] {
  const scoped = [...requestRemotes].filter(
    ([remote, heads]) => remotes.includes(remote) && heads.length > 0,
  )
  if (scoped.length === 0) {
    return [['git', 'fetch', '--all-remotes']]
  }
  const scopedNames = new Set(scoped.map(([remote]) => remote))
  const others = remotes.filter((remote) => !scopedNames.has(remote))
  const lists = others.length > 0 ? [['git', 'fetch', ...remoteFlags(others)]] : []
  for (const [remote, heads] of scoped) {
    lists.push(['git', 'fetch', ...remoteFlags([remote]), ...branchFlags(heads)])
  }
  return lists
}

// `--remote` takes a string pattern, so a remote named like a glob only names itself this way.
export function remoteFlags(remotes: readonly string[]): string[] {
  return remotes.flatMap((remote) => ['--remote', exactBookmark(remote)])
}

export function branchFlags(branches: readonly string[]): string[] {
  return [...new Set(branches)].flatMap((name) => ['--branch', exactBookmark(name)])
}
