import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, test } from 'vitest'
import { resolveMenu, type MenuManifest } from '../../shared/menus'
import type { CommitView, RequestState } from '../../shared/protocol'
import { commitMenuContext } from '../../webview/src/graph/commitMenuContext'

const manifest = (
  JSON.parse(readFileSync(resolve(__dirname, '../../package.json'), 'utf8')) as {
    contributes: MenuManifest
  }
).contributes

function offersCreateRequest(states: readonly RequestState[]): boolean {
  const commit = {
    commitId: 'abc',
    isImmutable: false,
    requests: states.map((state) => ({ state })),
  } as unknown as CommitView
  const context = commitMenuContext(commit, { repoId: '/repo', hasRemotes: true, hasForge: true })
  return resolveMenu(manifest, 'webview/context', { webviewId: 'ukemi.graph', ...context }).some(
    (entry) => entry.kind === 'command' && entry.command === 'ukemi.commit.createRequest',
  )
}

describe('Create Request in the menu of a change', () => {
  test.each(['draft', 'open', 'reviewed', 'approved'] as const)(
    'is hidden by a request that is %s',
    (state) => {
      expect(offersCreateRequest([state])).toBe(false)
      expect(offersCreateRequest(['merged', state])).toBe(false)
    },
  )

  test('is offered without a request and next to a finished one', () => {
    expect(offersCreateRequest([])).toBe(true)
    expect(offersCreateRequest(['merged'])).toBe(true)
    expect(offersCreateRequest(['closed'])).toBe(true)
  })
})
