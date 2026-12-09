import { createHash } from 'node:crypto'
import { z } from 'zod'
import {
  REACTIONS,
  type DiffPoint,
  type NewReviewThread,
  type PendingReviewApi,
  type Reaction,
  type ReactionKind,
  type ReviewComment,
  type ReviewThread,
  type ReviewVerdict,
} from './types'

export const DISCUSSIONS_PER_PAGE = 100
export const MAX_DISCUSSION_PAGES = 10

const linePointSchema = z.object({
  old_line: z.number().nullish(),
  new_line: z.number().nullish(),
})

const positionSchema = z.object({
  position_type: z.string().nullish(),
  old_path: z.string().nullish(),
  new_path: z.string().nullish(),
  old_line: z.number().nullish(),
  new_line: z.number().nullish(),
  head_sha: z.string().nullish(),
  line_range: z.object({ start: linePointSchema, end: linePointSchema }).nullish(),
})

const noteSchema = z.object({
  id: z.number(),
  body: z.string(),
  created_at: z.string(),
  system: z.boolean().optional(),
  resolvable: z.boolean().optional(),
  resolved: z.boolean().optional(),
  author: z.object({ username: z.string() }).nullish(),
  position: positionSchema.nullish(),
})

const discussionSchema = z.object({
  id: z.string(),
  notes: z.array(noteSchema),
})

export const discussionsSchema = z.array(discussionSchema)

type Discussion = z.infer<typeof discussionSchema>

function noteUrl(requestUrl: string, noteId: number): string {
  return `${requestUrl}#note_${noteId}`
}

type Position = z.infer<typeof positionSchema>

type PlacedThread = Pick<
  ReviewThread,
  'path' | 'oldPath' | 'side' | 'startLine' | 'line' | 'isOutdated'
>

function placement(position: Position | null | undefined, headSha: string): PlacedThread | null {
  const path = position?.new_path ?? position?.old_path
  if (!position || !path || position.position_type === 'image') {
    return null
  }
  const isFile = position.position_type === 'file'
  // Only a line of the old side alone is on the left.
  const isRight = position.new_line != null || position.old_line == null
  const line = isFile ? null : ((isRight ? position.new_line : position.old_line) ?? null)
  const start = position.line_range?.start
  const startLine = isFile ? null : ((isRight ? start?.new_line : start?.old_line) ?? line)
  return {
    path,
    oldPath: position.old_path ?? null,
    side: isRight ? 'right' : 'left',
    startLine,
    line,
    isOutdated: !!position.head_sha && !!headSha && position.head_sha !== headSha,
  }
}

// Diff threads only: a general comment on the request has no position.
export function reviewThreadOf(
  discussion: Discussion,
  headSha: string,
  requestUrl: string,
): ReviewThread | null {
  const notes = discussion.notes.filter((note) => !note.system)
  const placed = placement(notes[0]?.position, headSha)
  if (!placed) {
    return null
  }
  const resolvable = notes.filter((note) => note.resolvable)
  return {
    id: discussion.id,
    ...placed,
    isResolved: resolvable.length > 0 && resolvable.every((note) => note.resolved),
    comments: notes.map((note) => ({
      id: String(note.id),
      author: note.author?.username ?? null,
      body: note.body,
      createdAt: note.created_at,
      url: noteUrl(requestUrl, note.id),
      isDraft: false,
    })),
  }
}

export function reviewThreadsOf(
  discussions: readonly Discussion[],
  headSha: string,
  requestUrl: string,
): ReviewThread[] {
  return discussions.flatMap((discussion) => {
    const thread = reviewThreadOf(discussion, headSha, requestUrl)
    return thread ? [thread] : []
  })
}

export const awardsSchema = z.array(
  z.object({
    id: z.number(),
    name: z.string(),
    user: z.object({ id: z.number() }).nullish(),
  }),
)

export type GitlabAwards = z.infer<typeof awardsSchema>
type Award = GitlabAwards[number]

export const AWARDS_PER_PAGE = 100

const AWARD_NAMES: Record<ReactionKind, string> = {
  thumbsUp: 'thumbsup',
  thumbsDown: 'thumbsdown',
  laugh: 'laughing',
  hooray: 'tada',
  confused: 'confused',
  heart: 'heart',
  rocket: 'rocket',
  eyes: 'eyes',
}

// Award emoji without a GitHub reaction of the same meaning are left out.
export function reactionsOfAwards(awards: readonly Award[], userId: number | null): Reaction[] {
  return REACTIONS.flatMap((kind) => {
    const given = awards.filter((award) => award.name === AWARD_NAMES[kind])
    if (given.length === 0) {
      return []
    }
    const isMine = userId !== null && given.some((award) => award.user?.id === userId)
    return [{ kind, count: given.length, isMine }]
  })
}

const draftNoteSchema = z.object({
  id: z.number(),
  note: z.string(),
  discussion_id: z.string().nullish(),
  position: positionSchema.nullish(),
})

export const draftNotesSchema = z.array(draftNoteSchema)

// Reads pages until one comes back short; `isTruncated` when the last allowed page was full.
export async function readPages<T>(
  page: (number: number) => Promise<readonly T[]>,
): Promise<{ items: T[]; isTruncated: boolean }> {
  const items: T[] = []
  for (let number = 1; number <= MAX_DISCUSSION_PAGES; number++) {
    const listed = await page(number)
    items.push(...listed)
    if (listed.length < DISCUSSIONS_PER_PAGE) {
      return { items, isTruncated: false }
    }
  }
  return { items, isTruncated: true }
}

type DraftNote = z.infer<typeof draftNoteSchema>

export const DRAFT_THREAD_PREFIX = 'draft-'

function draftComment(draft: DraftNote): ReviewComment {
  return {
    id: String(draft.id),
    author: null,
    body: draft.note,
    createdAt: '',
    url: null,
    isDraft: true,
  }
}

// A draft reply joins its thread. A draft with a position of its own is a thread until published.
export function withDrafts(
  threads: readonly ReviewThread[],
  drafts: readonly DraftNote[],
  headSha: string,
): ReviewThread[] {
  const replies = new Map<string, ReviewComment[]>()
  const started: ReviewThread[] = []
  for (const draft of drafts) {
    if (draft.discussion_id) {
      replies.set(draft.discussion_id, [
        ...(replies.get(draft.discussion_id) ?? []),
        draftComment(draft),
      ])
      continue
    }
    const placed = placement(draft.position, headSha)
    if (placed) {
      started.push({
        id: `${DRAFT_THREAD_PREFIX}${draft.id}`,
        ...placed,
        isResolved: false,
        comments: [draftComment(draft)],
      })
    }
  }
  return [
    ...threads.map((thread) => {
      const added = replies.get(thread.id)
      return added ? { ...thread, comments: [...thread.comments, ...added] } : thread
    }),
    ...started,
  ]
}

const diffRefsSchema = z.object({
  diff_refs: z
    .object({ base_sha: z.string(), head_sha: z.string(), start_sha: z.string() })
    .nullish(),
})

function lineCode(path: string, point: DiffPoint): string {
  const hash = createHash('sha1').update(path).digest('hex')
  return `${hash}_${point.oldIndex}_${point.newIndex}`
}

function pointLines(point: DiffPoint): { old_line?: number; new_line?: number } {
  return {
    ...(point.oldLine === null ? {} : { old_line: point.oldLine }),
    ...(point.newLine === null ? {} : { new_line: point.newLine }),
  }
}

function rangePoint(path: string, point: DiffPoint) {
  return {
    line_code: lineCode(path, point),
    type: point.oldLine === null ? 'new' : 'old',
    ...pointLines(point),
  }
}

// A line on both sides of the diff carries both numbers, or GitLab places the note nowhere.
export function gitlabPosition(
  thread: NewReviewThread,
  refs: { base_sha: string; head_sha: string; start_sha: string },
): Record<string, unknown> {
  const isMultiLine =
    thread.start.oldIndex !== thread.end.oldIndex || thread.start.newIndex !== thread.end.newIndex
  return {
    position_type: 'text',
    base_sha: refs.base_sha,
    start_sha: refs.start_sha,
    head_sha: refs.head_sha,
    old_path: thread.oldPath,
    new_path: thread.path,
    ...pointLines(thread.end),
    ...(isMultiLine
      ? {
          line_range: {
            start: rangePoint(thread.path, thread.start),
            end: rangePoint(thread.path, thread.end),
          },
        }
      : {}),
  }
}

// Calls the API of one merge request: the path is relative to it.
export type GitlabRequestCall = (path: string, init?: RequestInit) => Promise<unknown>

function jsonBody(method: string, body: unknown): RequestInit {
  return { method, body: JSON.stringify(body) }
}

// GitLab keeps a user's draft notes on the merge request. Submitting publishes them all.
export class GitlabPendingReview implements PendingReviewApi {
  readonly verdicts: readonly ReviewVerdict[] = ['comment', 'approve']

  constructor(
    private readonly call: GitlabRequestCall,
    private readonly currentUserId: () => Promise<number>,
    private readonly forgetAwards: (noteId: string) => void = () => undefined,
  ) {}

  private async drafts(): Promise<DraftNote[]> {
    return draftNotesSchema.parse(await this.call(`/draft_notes?per_page=${DISCUSSIONS_PER_PAGE}`))
  }

  async addThread(thread: NewReviewThread): Promise<void> {
    const refs = diffRefsSchema.parse(await this.call('')).diff_refs
    if (!refs) {
      throw new Error('GitLab has not computed the diff of this merge request yet')
    }
    await this.call(
      '/draft_notes',
      jsonBody('POST', { note: thread.body, position: gitlabPosition(thread, refs) }),
    )
  }

  async reply(threadId: string, body: string): Promise<void> {
    await this.call(
      '/draft_notes',
      jsonBody('POST', { note: body, in_reply_to_discussion_id: threadId }),
    )
  }

  async editDraft(commentId: string, body: string): Promise<void> {
    await this.call(
      `/draft_notes/${encodeURIComponent(commentId)}`,
      jsonBody('PUT', { note: body }),
    )
  }

  async deleteDraft(commentId: string): Promise<void> {
    await this.call(`/draft_notes/${encodeURIComponent(commentId)}`, { method: 'DELETE' })
  }

  async submit(verdict: ReviewVerdict, body: string): Promise<void> {
    const drafts = await this.drafts()
    const hasBody = body.trim() !== ''
    if (drafts.length === 0 && !hasBody && verdict !== 'approve') {
      throw new Error('the review has no comments to submit')
    }
    // Approving first: a refused approval leaves the drafts and the summary unsent.
    if (verdict === 'approve') {
      await this.call('/approve', { method: 'POST' })
    }
    if (drafts.length > 0) {
      await this.call('/draft_notes/bulk_publish', { method: 'POST' })
    }
    if (hasBody) {
      await this.call('/notes', jsonBody('POST', { body }))
    }
  }

  // Reads the first page again after each round, as the deleted drafts leave it.
  async discard(): Promise<void> {
    for (let round = 0; round < MAX_DISCUSSION_PAGES; round++) {
      const drafts = await this.drafts()
      for (const draft of drafts) {
        await this.deleteDraft(String(draft.id))
      }
      if (drafts.length < DISCUSSIONS_PER_PAGE) {
        return
      }
    }
  }

  async setResolved(threadId: string, isResolved: boolean): Promise<void> {
    await this.call(`/discussions/${encodeURIComponent(threadId)}?resolved=${isResolved}`, {
      method: 'PUT',
    })
  }

  async setReaction(commentId: string, kind: ReactionKind, isOn: boolean): Promise<void> {
    this.forgetAwards(commentId)
    const awards = `/notes/${encodeURIComponent(commentId)}/award_emoji`
    const name = AWARD_NAMES[kind]
    if (isOn) {
      await this.call(awards, jsonBody('POST', { name }))
      return
    }
    const [given, userId] = await Promise.all([
      this.call(`${awards}?per_page=${AWARDS_PER_PAGE}`).then((body) => awardsSchema.parse(body)),
      this.currentUserId(),
    ])
    const mine = given.find((award) => award.name === name && award.user?.id === userId)
    if (mine) {
      await this.call(`${awards}/${mine.id}`, { method: 'DELETE' })
    }
  }
}
