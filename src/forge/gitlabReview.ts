import { z } from 'zod'
import type { ReviewThread } from './types'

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

// Diff threads only: a general comment on the request has no position.
export function reviewThreadOf(
  discussion: Discussion,
  headSha: string,
  requestUrl: string,
): ReviewThread | null {
  const notes = discussion.notes.filter((note) => !note.system)
  const position = notes[0]?.position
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
  const resolvable = notes.filter((note) => note.resolvable)
  return {
    id: discussion.id,
    path,
    oldPath: position.old_path ?? null,
    side: isRight ? 'right' : 'left',
    startLine,
    line,
    isResolved: resolvable.length > 0 && resolvable.every((note) => note.resolved),
    isOutdated: !!position.head_sha && !!headSha && position.head_sha !== headSha,
    comments: notes.map((note) => ({
      id: String(note.id),
      author: note.author?.username ?? null,
      body: note.body,
      createdAt: note.created_at,
      url: noteUrl(requestUrl, note.id),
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
