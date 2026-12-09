import { z } from 'zod'
import type { ChangedFile } from '../../../shared/model'
import type { FileViewState } from '../../forge/types'
import type { FileHunks } from './diffHunks'
import { SerialQueue } from '../../util/serialQueue'

// Changed: marked viewed, but its diff changed since.
export type ViewState = 'viewed' | 'unviewed' | 'changed'

// The fingerprint of each file's diff when it was marked viewed, by path.
export type ViewedMarks = Record<string, string>

export function localViewStates(
  files: readonly ChangedFile[],
  hunks: ReadonlyMap<string, FileHunks>,
  marks: ViewedMarks,
): Map<string, ViewState> {
  return new Map(
    files.map((file) => {
      const mark = marks[file.path]
      const state: ViewState =
        mark === undefined
          ? 'unviewed'
          : mark === hunks.get(file.path)?.fingerprint
            ? 'viewed'
            : 'changed'
      return [file.path, state]
    }),
  )
}

export function forgeViewStates(
  files: readonly ChangedFile[],
  states: ReadonlyMap<string, FileViewState>,
): Map<string, ViewState> {
  return new Map(
    files.map((file) => {
      const state = states.get(file.path)
      return [
        file.path,
        state === 'viewed' ? 'viewed' : state === 'dismissed' ? 'changed' : 'unviewed',
      ]
    }),
  )
}

export function unviewedFiles(
  files: readonly ChangedFile[],
  states: ReadonlyMap<string, ViewState>,
): ChangedFile[] {
  return files.filter((file) => states.get(file.path) !== 'viewed')
}

// The request's file at a path of either side of its diff: a renamed file has its old path on the left.
export function requestFileAt(
  files: readonly ChangedFile[],
  path: string,
): ChangedFile | undefined {
  return files.find((file) => file.path === path) ?? files.find((file) => file.sourcePath === path)
}

export function viewedCount(states: ReadonlyMap<string, ViewState>): number {
  return [...states.values()].filter((state) => state === 'viewed').length
}

export interface KeyValueStore {
  get(key: string): unknown
  update(key: string, value: unknown): PromiseLike<void>
}

const STORE_KEY = 'ukemi.review.viewed'
export const MAX_STORED_REQUESTS = 50

const storedSchema = z.array(
  z.object({ request: z.string(), marks: z.record(z.string(), z.string()) }),
)

type Stored = z.infer<typeof storedSchema>

// The viewed marks of the requests reviewed last, kept where the host keeps workspace state.
// Writes run one after another: each reads what the one before it wrote.
export class ViewedStore {
  private readonly writes = new SerialQueue()

  constructor(private readonly store: KeyValueStore) {}

  private read(): Stored {
    const parsed = storedSchema.safeParse(this.store.get(STORE_KEY))
    return parsed.success ? parsed.data : []
  }

  marks(request: string): ViewedMarks {
    return this.read().find((entry) => entry.request === request)?.marks ?? {}
  }

  // A null fingerprint takes the mark away. The request moves to the front of the list.
  set(request: string, changes: Readonly<Record<string, string | null>>): Promise<void> {
    return this.writes.run(() => this.write(request, changes))
  }

  private async write(
    request: string,
    changes: Readonly<Record<string, string | null>>,
  ): Promise<void> {
    const stored = this.read()
    const marks = { ...(stored.find((entry) => entry.request === request)?.marks ?? {}) }
    for (const [path, fingerprint] of Object.entries(changes)) {
      if (fingerprint === null) {
        delete marks[path]
      } else {
        marks[path] = fingerprint
      }
    }
    const others = stored.filter((entry) => entry.request !== request)
    await this.store.update(
      STORE_KEY,
      [{ request, marks }, ...others].slice(0, MAX_STORED_REQUESTS),
    )
  }
}
