import { QueryClientProvider } from '@tanstack/react-query'
import { cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { createQueryClient } from '@/api/query-client'
import type { ChangesPayload } from '@open-mercato/cezar-api-client'

import { RepoChangesSection } from './repo-changes'

const realScrollIntoView = HTMLElement.prototype.scrollIntoView
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  HTMLElement.prototype.scrollIntoView = realScrollIntoView
})

const CHANGES: ChangesPayload = {
  files: [
    {
      path: 'notes.md',
      status: 'added',
      adds: 2,
      dels: 0,
      binary: false,
      patch: 'diff --git a/notes.md b/notes.md\n--- /dev/null\n+++ b/notes.md\n@@ -0,0 +1,2 @@\n+one\n+two\n',
    },
    {
      path: 'src/a.ts',
      status: 'modified',
      adds: 1,
      dels: 1,
      binary: false,
      patch: 'diff --git a/src/a.ts b/src/a.ts\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1 @@\n-gone\n+one\n',
    },
  ],
  stat: { adds: 3, dels: 1, files: 2 },
}

function renderSection() {
  HTMLElement.prototype.scrollIntoView = vi.fn()
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
    const body = String(input) === '/api/v1/repo/changes' ? CHANGES : {}
    return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } })
  }))
  render(
    <QueryClientProvider client={createQueryClient()}>
      <MemoryRouter>
        <RepoChangesSection />
      </MemoryRouter>
    </QueryClientProvider>,
  )
}

/** The disclosure bar and whether the tree it folds shows below md. */
function disclosure() {
  const bar = document.querySelector<HTMLButtonElement>('[data-slot="changes-tree-toggle"]')!
  const body = document.getElementById(bar.getAttribute('aria-controls')!)!
  return { bar, open: bar.getAttribute('aria-expanded') === 'true' && body.dataset.state === 'open' }
}

describe('the Git view changed-files tree on a phone (hearsay-tools/squawk#4852)', () => {
  it('folds the tree into a closed bar with the file count, opens on tap and closes on a pick that it then names', async () => {
    renderSection()
    await waitFor(() => expect(document.querySelectorAll('[data-slot="diff-file"]')).toHaveLength(2))
    expect(disclosure().open).toBe(false)
    expect(disclosure().bar.textContent).toContain('Changed files (2)')
    expect(document.querySelector('[data-slot="changes-tree-toggle-detail"]')).toBeNull()

    fireEvent.click(disclosure().bar)
    expect(disclosure().open).toBe(true)
    fireEvent.click([...document.querySelectorAll('[data-slot="changes-tree"] button')].find((row) => row.textContent?.includes('notes.md'))!)

    expect(disclosure().open).toBe(false)
    expect(document.querySelector('[data-slot="changes-tree-toggle-detail"]')?.textContent).toBe('notes.md')
  })
})

it('folds the tree before it scrolls to the picked file, so the scroll targets the folded layout', async () => {
  renderSection()
  await waitFor(() => expect(document.querySelectorAll('[data-slot="diff-file"]')).toHaveLength(2))
  const states: Array<string | undefined> = []
  HTMLElement.prototype.scrollIntoView = vi.fn(() => {
    const bar = document.querySelector('[data-slot="changes-tree-toggle"]')!
    states.push(document.getElementById(bar.getAttribute('aria-controls')!)!.dataset.state)
  })
  fireEvent.click(disclosure().bar)
  fireEvent.click([...document.querySelectorAll('[data-slot="changes-tree"] button')].find((row) => row.textContent?.includes('notes.md'))!)

  expect(states).toEqual(['closed'])
})
