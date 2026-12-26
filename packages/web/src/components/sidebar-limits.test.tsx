import { RUN_STATUS } from '@open-mercato/cezar-api-client/contract/test-factories.testkit'
import { QueryClientProvider } from '@tanstack/react-query'
import { cleanup, render, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { setApiScope } from '@open-mercato/cezar-api-client/utils/project-scope'
import type { RunRecord } from '@open-mercato/cezar-api-client'
import { createQueryClient } from '@/api/query-client'
import { makeHealthResponse } from '@/test/multi-host.testkit'
import { summaryOf } from '@/test/run-summary-fixture'
import { SidebarOriginProvider } from './sidebar-origin-filter'
import { TaskQuickListContainer } from './task-quick-list'

const FIXED_TIME = '2026-07-14T10:00:00Z'

// 12 unpinned Needs you rows + 1 pinned/1 unpinned Working + 1 pinned/1 unpinned Finished.
const runs = ([
  ...Array.from({ length: 12 }, (_, index) => {
    const number = index + 1
    return {
      id: `n${number}`,
      title: `Needs ${number}`,
      workflow: 'default',
      task: 'task',
      status: RUN_STATUS.waiting,
      createdAt: FIXED_TIME,
      tokensUsed: 0,
      archived: false,
      steps: [],
    }
  }),
  { id: 'w-pin', title: 'Pinned working', workflow: 'default', task: 'task', status: RUN_STATUS.running, pinned: true, createdAt: FIXED_TIME, tokensUsed: 0, archived: false, steps: [] },
  { id: 'w-plain', title: 'Unpinned working', workflow: 'default', task: 'task', status: RUN_STATUS.running, createdAt: FIXED_TIME, tokensUsed: 0, archived: false, steps: [] },
  { id: 'f-pin', title: 'Pinned finished', workflow: 'default', task: 'task', status: RUN_STATUS.done, pinned: true, createdAt: FIXED_TIME, tokensUsed: 0, archived: false, steps: [] },
  { id: 'f-plain', title: 'Unpinned finished', workflow: 'default', task: 'task', status: RUN_STATUS.done, createdAt: FIXED_TIME, tokensUsed: 0, archived: false, steps: [] },
] as RunRecord[]).map(summaryOf)

const EXPECTED_IDS = [...Array.from({ length: 12 }, (_, i) => `n${i + 1}`), 'w-pin', 'w-plain', 'f-pin', 'f-plain']
beforeEach(() => {
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {} }))
})
afterEach(() => { cleanup(); localStorage.clear(); setApiScope(null); vi.unstubAllGlobals() })

/** Serves the run list, and returns the paths the task list asked for. */
function stubRuns(): string[] {
  const requested: string[] = []
  vi.stubGlobal('fetch', vi.fn(async input => {
    const url = String(input).replace('?archived=recent', ''); requested.push(url)
    return new Response(JSON.stringify(url.endsWith('/run-summaries') ? runs : url.endsWith('/health') ? makeHealthResponse('boot') : {}), { status: 200 })
  }))
  return requested
}

function renderTaskList(client: ReturnType<typeof createQueryClient>, projectId: string) {
  render(<QueryClientProvider client={client}><MemoryRouter initialEntries={[`/p/${projectId}/tasks/n1`]}><SidebarOriginProvider>
    <TaskQuickListContainer projectId={projectId} />
  </SidebarOriginProvider></MemoryRouter></QueryClientProvider>)
  return () => Array.from(document.querySelectorAll('[data-slot="task-row"]')).map(el => el.getAttribute('data-run-id'))
}

it.each(['boot', 'shop'])('renders every unarchived task uncapped from the named project (project: %s)', async (projectId) => {
  // Legacy stored sidebarLimits remain readable in cache/storage without capping Needs you.
  setApiScope('other')
  const client = createQueryClient()
  client.setQueryData([projectId, 'ui-state'], { sidebarLimits: { overall: 3, needsYou: 1, finished: 1, working: 1 } })
  const requested = stubRuns()
  const visible = renderTaskList(client, projectId)
  await waitFor(() => expect(visible()).toEqual(EXPECTED_IDS))
  expect(requested.filter(url => url.endsWith('/run-summaries'))).toEqual([`/api/v1/p/${projectId}/run-summaries`])
  expect(requested.some(url => url.includes('/p/other/ui-state'))).toBe(false)
})

it.each([null, [], 3, 'bad', { overall: -1, needsYou: 1, finished: 0, working: 1.5 }].map(sidebarLimits => ({ sidebarLimits })))('ignores malformed stored sidebarLimits $sidebarLimits without error', async ({ sidebarLimits }) => {
  const client = createQueryClient()
  client.setQueryData(['boot', 'ui-state'], { sidebarLimits })
  stubRuns()
  const visible = renderTaskList(client, 'boot')
  await waitFor(() => expect(visible()).toEqual(EXPECTED_IDS))
})
