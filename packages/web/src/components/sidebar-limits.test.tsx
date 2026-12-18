import { RUN_STATUS } from '@open-mercato/cezar-api-client/contract/test-factories.testkit'
import { QueryClientProvider } from '@tanstack/react-query'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { setApiScope } from '@open-mercato/cezar-api-client/utils/project-scope'
import type { ProjectListEntry, RunRecord } from '@open-mercato/cezar-api-client'
import { createQueryClient } from '@/api/query-client'
import { makeHealthResponse } from '@/test/multi-host.testkit'
import { summaryOf } from '@/test/run-summary-fixture'
import { SidebarOriginProvider } from './sidebar-origin-filter'
import { AppShell } from './app-shell'
import { ThemeProvider } from './theme-provider'
import { TaskQuickListContainer } from './task-quick-list'

const FIXED_TIME = '2026-07-14T10:00:00Z'
const project: ProjectListEntry = { id: 'boot', name: 'Boot', root: '/boot', addedAt: FIXED_TIME, lastOpenedAt: FIXED_TIME, source: 'local', status: 'ok', repoUrl: 'https://github.com/o/r' }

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
      referencedIssueUrl: `https://github.com/o/r/issues/${number}`,
    }
  }),
  { id: 'w-pin', title: 'Pinned working', workflow: 'default', task: 'task', status: RUN_STATUS.running, pinned: true, createdAt: FIXED_TIME, tokensUsed: 0, archived: false, steps: [], referencedIssueUrl: 'https://github.com/o/r/issues/21' },
  { id: 'w-plain', title: 'Unpinned working', workflow: 'default', task: 'task', status: RUN_STATUS.running, createdAt: FIXED_TIME, tokensUsed: 0, archived: false, steps: [], referencedIssueUrl: 'https://github.com/o/r/issues/22' },
  { id: 'f-pin', title: 'Pinned finished', workflow: 'default', task: 'task', status: RUN_STATUS.done, pinned: true, createdAt: FIXED_TIME, tokensUsed: 0, archived: false, steps: [], referencedIssueUrl: 'https://github.com/o/r/issues/31' },
  { id: 'f-plain', title: 'Unpinned finished', workflow: 'default', task: 'task', status: RUN_STATUS.done, createdAt: FIXED_TIME, tokensUsed: 0, archived: false, steps: [], referencedIssueUrl: 'https://github.com/o/r/issues/32' },
] as RunRecord[]).map(summaryOf)

const EXPECTED_IDS = [...Array.from({ length: 12 }, (_, i) => `n${i + 1}`), 'w-pin', 'w-plain', 'f-pin']
const EXPECTED_ISSUES = [...Array.from({ length: 12 }, (_, i) => String(i + 1)), '21', '22', '31'].sort()
beforeEach(() => {
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {} }))
  vi.stubGlobal('ResizeObserver', class { observe() {}; unobserve() {}; disconnect() {} })
})
afterEach(() => { cleanup(); localStorage.clear(); setApiScope(null); vi.unstubAllGlobals() })

function renderSidebar(client: ReturnType<typeof createQueryClient>, surface: 'desktop' | 'mobile', projectId: string, boot: boolean) {
  render(<QueryClientProvider client={client}><ThemeProvider><MemoryRouter initialEntries={[`/p/${projectId}/`]}><SidebarOriginProvider>
    <AppShell sidebarProjectId={projectId} taskQuickList={<TaskQuickListContainer projectId={projectId} boot={boot} />}><p>route</p></AppShell>
  </SidebarOriginProvider></MemoryRouter></ThemeProvider></QueryClientProvider>)
  if (surface === 'mobile') fireEvent.click(screen.getByRole('button', { name: /^Open projects/ }))
  const container = document.querySelector(surface === 'desktop' ? '[data-slot="sidebar"]' : '[data-slot="drawer-tasks"]')!
  return () => Array.from(container.querySelectorAll('[data-slot="task-row"]')).map(el => el.getAttribute('data-run-id'))
}

it.each([['desktop', true], ['mobile', true], ['desktop', false], ['mobile', false]] as const)('%s renders uncapped Needs you and all Working and pinned history and requests matching references (boot alias: %s)', async (surface, boot) => {
  const projectId = boot ? 'boot' : 'shop'
  const cacheScope = boot ? 'default' : projectId
  // Legacy stored sidebarLimits remain readable in cache/storage without capping Needs you.
  setApiScope('other')
  const client = createQueryClient()
  client.setQueryData([cacheScope, 'ui-state'], { sidebarLimits: { overall: 3, needsYou: 1, finished: 1, working: 1 } })
  const requested: string[] = []
  vi.stubGlobal('fetch', vi.fn(async input => {
    const url = String(input).replace('?archived=recent', ''); requested.push(url)
    const body = url.endsWith('/projects') ? { projects: [{ ...project, id: projectId }], bootProject: 'boot' } : url.endsWith('/run-summaries') ? runs : url.endsWith('/health') ? makeHealthResponse('boot') : url.includes('/ref-status') ? { available: true, prs: {}, issues: {}, conflicts: [], recheckAfterMs: null } : {}
    return new Response(JSON.stringify(body), { status: 200 })
  }))
  const visible = renderSidebar(client, surface, projectId, boot)
  await waitFor(() => expect(visible()).toEqual(EXPECTED_IDS))
  await waitFor(() => expect(requested.some(url => url.includes('/ref-status'))).toBe(true))
  const numbers = () => [...new Set(requested.filter(url => url.includes('/ref-status')).flatMap(url => new URL(url, 'http://localhost').searchParams.get('issues')?.split(',') ?? []))].sort()
  expect(numbers()).toEqual(EXPECTED_ISSUES)
  expect(requested.some(url => url.includes('/p/other/ui-state'))).toBe(false)
})

it.each((['desktop', 'mobile'] as const).flatMap(surface => [null, [], 3, 'bad', { overall: -1, needsYou: 1, finished: 0, working: 1.5 }].map(sidebarLimits => ({ surface, sidebarLimits }))))('$surface ignores malformed stored sidebarLimits $sidebarLimits without error', async ({ surface, sidebarLimits }) => {
  const client = createQueryClient()
  client.setQueryData(['default', 'ui-state'], { sidebarLimits })
  const requested: string[] = []
  vi.stubGlobal('fetch', vi.fn(async input => {
    const url = String(input).replace('?archived=recent', ''); requested.push(url)
    return new Response(JSON.stringify(url.endsWith('/projects') ? { projects: [project], bootProject: 'boot' } : url.endsWith('/run-summaries') ? runs : url.endsWith('/health') ? makeHealthResponse('boot') : url.includes('/ref-status') ? { available: true, prs: {}, issues: {}, conflicts: [], recheckAfterMs: null } : {}))
  }))
  const visible = renderSidebar(client, surface, 'boot', true)
  await waitFor(() => expect(visible()).toEqual(EXPECTED_IDS))
  await waitFor(() => expect(requested.some(url => url.includes('/ref-status'))).toBe(true))
  expect([...new Set(requested.filter(url => url.includes('/ref-status')).flatMap(url => new URL(url, 'http://localhost').searchParams.get('issues')?.split(',') ?? []))].sort()).toEqual(EXPECTED_ISSUES)
})
