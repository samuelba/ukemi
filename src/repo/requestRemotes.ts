import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { z } from 'zod'
import type { RequestRemoteHeads } from '../jj/fetchPlan'
import { repositoryStore } from './workspaceFolder'

// The remotes Ukemi added to check out requests from forks. Only these are ever offered for
// removal, and only their request heads are fetched. They live with the repository, so every
// window and workspace of it sees them.

const requestSchema = z.object({
  number: z.number().int().positive(),
  headBranch: z.string().min(1),
})

const remoteSchema = z.object({
  name: z.string().min(1),
  url: z.string().min(1),
  requests: z.array(requestSchema),
})

const fileSchema = z.object({
  version: z.literal(1),
  remotes: z.array(remoteSchema),
})

export type RequestRemote = z.infer<typeof remoteSchema>
export type RemoteRequest = z.infer<typeof requestSchema>

export function requestRemotesPath(root: string): string {
  return join(repositoryStore(root), 'ukemi', 'request-remotes.json')
}

// Null when the file exists but cannot be read, such as one a newer Ukemi wrote.
async function loadRequestRemotes(root: string): Promise<RequestRemote[] | null> {
  let text: string
  try {
    text = await readFile(requestRemotesPath(root), 'utf8')
  } catch (error: unknown) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? [] : null
  }
  try {
    const parsed = fileSchema.safeParse(JSON.parse(text))
    return parsed.success ? parsed.data.remotes : null
  } catch {
    return null
  }
}

export async function readRequestRemotes(root: string): Promise<RequestRemote[]> {
  return (await loadRequestRemotes(root)) ?? []
}

const pendingWrites = new Map<string, Promise<void>>()

// Updates run one after another, and a file that cannot be read is never overwritten, so no
// record is lost.
function updateRequestRemotes(
  root: string,
  update: (remotes: readonly RequestRemote[]) => RequestRemote[] | null,
): Promise<void> {
  const path = requestRemotesPath(root)
  const previous = pendingWrites.get(path) ?? Promise.resolve()
  const next = previous
    .catch(() => undefined)
    .then(async () => {
      const current = await loadRequestRemotes(root)
      if (current === null) {
        throw new Error(`cannot read ${path}; remove it to let Ukemi start over`)
      }
      const remotes = update(current)
      if (remotes === null) {
        return
      }
      await mkdir(dirname(path), { recursive: true })
      const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`
      await writeFile(temporary, `${JSON.stringify({ version: 1, remotes }, null, 2)}\n`)
      await rename(temporary, path)
    })
  pendingWrites.set(path, next)
  return next
}

export function withRemoteRequest(
  remotes: readonly RequestRemote[],
  remote: { name: string; url: string },
  request: RemoteRequest,
): RequestRemote[] {
  const existing = remotes.find((entry) => entry.name === remote.name)
  if (!existing) {
    return [...remotes, { name: remote.name, url: remote.url, requests: [request] }]
  }
  const requests = [
    ...existing.requests.filter((entry) => entry.number !== request.number),
    request,
  ]
  return remotes.map((entry) => (entry === existing ? { ...entry, requests } : entry))
}

export function withoutRemote(remotes: readonly RequestRemote[], name: string): RequestRemote[] {
  return remotes.filter((entry) => entry.name !== name)
}

export function remoteHeads(remotes: readonly RequestRemote[]): RequestRemoteHeads {
  return new Map(
    remotes.map((entry) => [entry.name, entry.requests.map((request) => request.headBranch)]),
  )
}

export function recordRemoteRequest(
  root: string,
  remote: { name: string; url: string },
  request: RemoteRequest,
): Promise<void> {
  return updateRequestRemotes(root, (remotes) => withRemoteRequest(remotes, remote, request))
}

export function forgetRequestRemote(root: string, name: string): Promise<void> {
  return updateRequestRemotes(root, (remotes) =>
    remotes.some((entry) => entry.name === name) ? withoutRemote(remotes, name) : null,
  )
}

export async function readRemoteHeads(root: string): Promise<RequestRemoteHeads> {
  return remoteHeads(await readRequestRemotes(root))
}
