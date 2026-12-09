import type { ForgeKind } from '../../../shared/protocol'
import type { RequestOverview } from '../../forge/types'
import { hardLineBreaks } from './markdownBlocks'

const STATE_LABEL: Readonly<Record<RequestOverview['state'], string>> = {
  open: 'Open',
  merged: 'Merged',
  closed: 'Closed',
}

function people(names: readonly string[]): string {
  return names.length > 0 ? names.map((name) => `@${name}`).join(', ') : 'none'
}

function code(text: string): string {
  return `\`${text.replaceAll('`', "'")}\``
}

// GitLab links its uploads from the project root, which a preview outside GitLab cannot resolve.
export function absoluteUploads(body: string, requestUrl: string, kind: ForgeKind): string {
  const marker = requestUrl.indexOf('/-/merge_requests/')
  if (kind !== 'gitlab' || marker < 0) {
    return body
  }
  const project = requestUrl.slice(0, marker)
  return body
    .replace(/\]\(\/uploads\//g, `](${project}/uploads/`)
    .replace(/(src|href)="\/uploads\//g, `$1="${project}/uploads/`)
}

export function overviewMarkdown(overview: RequestOverview, kind: ForgeKind): string {
  const forge = kind === 'gitlab' ? 'GitLab' : 'GitHub'
  const status = [
    `**${STATE_LABEL[overview.state]}**`,
    ...(overview.isDraft ? ['Draft'] : []),
    `by @${overview.author ?? 'unknown'}`,
    `opened ${overview.createdAt.slice(0, 10)}`,
    ...(overview.isFork ? ['from a fork'] : []),
  ]
  const details = [
    `| | |`,
    `|---|---|`,
    `| Branches | ${code(overview.headBranch)} → ${code(overview.baseBranch)} |`,
    `| Assignees | ${people(overview.assignees)} |`,
    `| Reviewers | ${people(overview.reviewers)} |`,
    ...(overview.labels.length > 0 ? [`| Labels | ${overview.labels.map(code).join(' ')} |`] : []),
  ]
  const trimmed = overview.body.trim()
  const body = kind === 'github' ? hardLineBreaks(trimmed) : trimmed
  return [
    `# ${overview.title} (#${overview.number})`,
    '',
    status.join(' · '),
    '',
    ...details,
    '',
    `[Open on ${forge}](${overview.url})`,
    '',
    '---',
    '',
    body ? absoluteUploads(body, overview.url, kind) : '_No description._',
    '',
  ].join('\n')
}
