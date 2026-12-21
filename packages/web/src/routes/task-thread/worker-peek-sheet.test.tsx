import { useState } from 'react'
import { workerInspectionSchema } from '@open-mercato/cezar-api-client/contract/delegation'
import { RUN_STATUS } from '@open-mercato/cezar-api-client/contract/test-factories.testkit'
import { QueryClientProvider } from '@tanstack/react-query'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { ProjectScopeProvider } from '@/api/project-scope-context'
import { createQueryClient } from '@/api/query-client'
import type { ApiRun, WorkerInspection } from '@open-mercato/cezar-api-client'

import { WorkerPeekSheet, WorkerPeekTrigger } from './worker-peek-sheet'

vi.mock('./task-transcript', () => ({
  TaskTranscript: ({ run }: { run: ApiRun }) => <div data-slot="mock-transcript">Transcript for {run.id}</div>,
}))

vi.mock('@/api/run-history', () => ({
  useRunHistory: () => ({
    visibleEvents: [],
    currentEvents: [],
    isPending: false,
    hasOlder: false,
    loadOlder: vi.fn(),
    prefetchOlder: vi.fn(),
    jumpToLatest: vi.fn(),
  }),
}))

const STATUS = workerInspectionSchema.shape.status.enum
const WORKER = '10000000-0000-4000-8000-000000000002'
const PARENT = '10000000-0000-4000-8000-000000000001'
// real-clock: fixture timestamp only; no test here reads the clock.
const AT = '2026-09-06T00:00:00.000Z'

const inspection: WorkerInspection = {
  workerId: WORKER,
  parentRunId: PARENT,
  settled: false,
  status: STATUS.running,
  backend: 'codex',
  model: 'gpt-6.1-sol',
  effort: 'high',
  workspace: { ownerRunId: PARENT, resourceId: PARENT, kind: 'shared', path: '/w', hostRunId: PARENT, baselineSha: 'a'.repeat(40) },
}

const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } })

afterEach(() => { cleanup(); vi.unstubAllGlobals() })

function PeekHarness() {
  const [peekId, setPeekId] = useState<string | null>(null)
  return (
    <>
      <WorkerPeekTrigger workerId={WORKER} onPeek={() => setPeekId(WORKER)} />
      <WorkerPeekSheet workerId={peekId} worker={inspection} shown="running" title="Re-review candidate" onClose={() => setPeekId(null)} />
    </>
  )
}

describe('WorkerPeekSheet (hearsay-tools/squawk#5641)', () => {
  it('opens a sheet with worker title, agent metadata, transcript, and an Open task link', async () => {
    const workerRun = {
      id: WORKER, squawkCode: '4533.7', title: 'Re-review candidate', task: 'Re-review candidate',
      workflow: 'quick-task', status: RUN_STATUS.running, createdAt: AT, tokensUsed: 0, archived: false, steps: [],
    } as ApiRun
    vi.stubGlobal('fetch', vi.fn(async () => json(workerRun)))
    const client = createQueryClient(); client.setDefaultOptions({ queries: { retry: false } })
    render(
      <QueryClientProvider client={client}>
        <ProjectScopeProvider projectId="sample">
          <MemoryRouter initialEntries={[`/p/sample/tasks/${PARENT}/overview`]}>
            <PeekHarness />
          </MemoryRouter>
        </ProjectScopeProvider>
      </QueryClientProvider>,
    )

    expect(screen.queryByRole('dialog')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: `Peek at worker ${WORKER}` }))
    expect(await screen.findByText(`Transcript for ${WORKER}`)).toBeTruthy()
    const dialog = screen.getByRole('dialog')
    expect(dialog.textContent).toContain('4533.7')
    expect(dialog.textContent).toContain('Re-review candidate')
    expect(dialog.textContent).toContain('codex · gpt-6.1-sol · high · shared worktree')
    expect(screen.getByRole('link', { name: 'Open task' }).getAttribute('href')).toBe(`/p/sample/tasks/${WORKER}`)
  })

  it('shows a deleted-history message and hides Open task on 404', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => json({ error: 'Not found' }, 404)))
    const client = createQueryClient(); client.setDefaultOptions({ queries: { retry: false } })
    render(
      <QueryClientProvider client={client}>
        <ProjectScopeProvider projectId="sample">
          <MemoryRouter initialEntries={[`/p/sample/tasks/${PARENT}/overview`]}>
            <PeekHarness />
          </MemoryRouter>
        </ProjectScopeProvider>
      </QueryClientProvider>,
    )

    fireEvent.click(screen.getByRole('button', { name: `Peek at worker ${WORKER}` }))
    expect(await screen.findByText("This task's history is gone.")).toBeTruthy()
    expect(screen.queryByRole('link', { name: 'Open task' })).toBeNull()
  })
})
