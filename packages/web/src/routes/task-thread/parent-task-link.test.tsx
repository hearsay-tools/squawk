import { workerInspectionSchema } from '@open-mercato/cezar-api-client/contract/delegation'
import { RUN_STATUS } from '@open-mercato/cezar-api-client/contract/test-factories.testkit'
import { QueryClientProvider } from '@tanstack/react-query'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { ProjectScopeProvider } from '@/api/project-scope-context'
import { createQueryClient } from '@/api/query-client'
import type { ApiRun, WorkerInspection } from '@open-mercato/cezar-api-client'

import { CompactParentTaskLink, ParentTaskLink } from './parent-task-link'

const STATUS = workerInspectionSchema.shape.status.enum
const PARENT = '10000000-0000-4000-8000-000000000001'
const W1 = '10000000-0000-4000-8000-000000000002'
const W2 = '10000000-0000-4000-8000-000000000003'
// real-clock: fixture timestamp only; no test here reads the clock.
const AT = '2026-09-06T00:00:00.000Z'

const workspaceOf = (id: string) => ({ ownerRunId: id, resourceId: id, kind: 'owned-isolated' as const, path: `/w/${id}`, branch: `cez/${id.slice(-4)}`, baselineSha: 'a'.repeat(40) })

const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } })

afterEach(() => { cleanup(); vi.unstubAllGlobals() })

describe('ParentTaskLink & sibling worker switcher (hearsay-tools/squawk#5641)', () => {
  it('links to the parent Overview and offers a sibling worker switcher when multiple workers exist', async () => {
    const parentRun = {
      id: PARENT, squawkCode: '4533', title: 'Parent release', task: 'Parent release',
      workflow: 'quick-task', status: RUN_STATUS.waiting, createdAt: AT, tokensUsed: 0, archived: false, steps: [],
      delegation: { role: 'root', permissions: [], receipts: [
        { requestId: W1, workerId: W1, requestHash: 'b'.repeat(64) },
        { requestId: W2, workerId: W2, requestHash: 'b'.repeat(64) },
      ] },
    } as ApiRun
    const workers: WorkerInspection[] = [
      { workerId: W1, parentRunId: PARENT, settled: false, status: STATUS.running, backend: 'codex', model: 'gpt-6.1-sol', effort: 'high', workspace: workspaceOf(W1) },
      { workerId: W2, parentRunId: PARENT, settled: true, status: STATUS.done, backend: 'antigravity', model: 'gemini-4-neon', effort: 'high', workspace: workspaceOf(W2) },
    ]
    vi.stubGlobal('fetch', vi.fn(async (url: RequestInfo | URL) => {
      const path = String(url)
      if (path.endsWith(`/runs/${PARENT}/relationships`)) {
        return json({
          workers,
          titles: [
            { id: W1, squawkCode: '4533.1', title: 'Review candidate' },
            { id: W2, squawkCode: '4533.2', title: 'Fix launcher' },
          ],
        })
      }
      if (path.endsWith(`/runs/${PARENT}`)) return json(parentRun)
      return json([])
    }))

    const client = createQueryClient(); client.setDefaultOptions({ queries: { retry: false } })
    render(
      <QueryClientProvider client={client}>
        <ProjectScopeProvider projectId="sample">
          <MemoryRouter initialEntries={[`/p/sample/tasks/${W1}`]}>
            <ParentTaskLink id={PARENT} currentRunId={W1} />
          </MemoryRouter>
        </ProjectScopeProvider>
      </QueryClientProvider>,
    )

    const parentLink = await screen.findByRole('link', { name: `Parent task ${PARENT}` })
    expect(parentLink.getAttribute('href')).toBe(`/p/sample/tasks/${PARENT}/overview`)
    await waitFor(() => expect(parentLink.textContent).toContain('Parent release'))

    const switcher = await screen.findByRole('button', { name: 'Switch worker (2 workers)' })
    fireEvent.pointerDown(switcher, { button: 0, ctrlKey: false })
    const w2Item = await screen.findByRole('menuitem', { name: /Fix launcher/ })
    expect(w2Item.getAttribute('href')).toBe(`/p/sample/tasks/${W2}`)
    expect(w2Item.textContent).toContain('antigravity · gemini-4-neon · high')
  })

  it('links CompactParentTaskLink to the parent Overview', () => {
    render(
      <ProjectScopeProvider projectId="sample">
        <MemoryRouter initialEntries={[`/p/sample/tasks/${W1}`]}>
          <CompactParentTaskLink id={PARENT} />
        </MemoryRouter>
      </ProjectScopeProvider>,
    )
    expect(screen.getByRole('link', { name: `Parent task ${PARENT}` }).getAttribute('href')).toBe(`/p/sample/tasks/${PARENT}/overview`)
  })
})
