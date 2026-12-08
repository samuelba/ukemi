import { z } from 'zod'
import type { HeadRepository, OpenRequest, RequestHead, RequestLifecycle } from './types'

export const MAX_OPEN_MERGE_REQUESTS = 100

export const checkoutMergeRequestSchema = z.object({
  iid: z.number(),
  title: z.string(),
  web_url: z.string(),
  state: z.string(),
  draft: z.boolean().optional(),
  work_in_progress: z.boolean().optional(),
  source_branch: z.string(),
  target_branch: z.string(),
  source_project_id: z.number().nullish(),
  target_project_id: z.number(),
  sha: z.string().nullish(),
  author: z.object({ username: z.string() }).nullish(),
})

type CheckoutMergeRequest = z.infer<typeof checkoutMergeRequestSchema>

export const sourceProjectSchema = z.object({
  path_with_namespace: z.string(),
  http_url_to_repo: z.string(),
  ssh_url_to_repo: z.string(),
})

export function openMergeRequest(mr: CheckoutMergeRequest): OpenRequest {
  return {
    number: mr.iid,
    title: mr.title,
    author: mr.author?.username ?? null,
    isDraft: mr.draft ?? mr.work_in_progress ?? false,
    headBranch: mr.source_branch,
    baseBranch: mr.target_branch,
    // GitLab drops the source project id once a fork is deleted.
    isFork: mr.source_project_id !== mr.target_project_id,
  }
}

export function headRepository(project: z.infer<typeof sourceProjectSchema>): HeadRepository {
  const path = project.path_with_namespace
  return {
    projectPath: path,
    owner: path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : path,
    httpsUrl: project.http_url_to_repo,
    sshUrl: project.ssh_url_to_repo,
  }
}

export function mergeRequestHead(
  mr: CheckoutMergeRequest,
  repository: HeadRepository | null,
): RequestHead {
  return {
    ...openMergeRequest(mr),
    url: mr.web_url,
    headSha: mr.sha ?? '',
    headRepository: repository,
  }
}

export function mergeRequestLifecycle(state: string): RequestLifecycle {
  if (state === 'merged') {
    return 'merged'
  }
  return state === 'closed' ? 'closed' : 'open'
}
