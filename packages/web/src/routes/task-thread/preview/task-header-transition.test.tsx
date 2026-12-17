import { createRoot, type Root } from 'react-dom/client'
import { MemoryRouter, Route, Routes, useNavigate } from 'react-router'
import { afterEach, describe, expect, it, vi } from 'vitest'

vi.mock('@/api/queries', () => ({
  useRun: (id: string) => ({ data: { id, worktreePath: '/w', previewServers: [] }, isError: false }),
  useHealth: () => ({ data: { capabilities: { preview: true } }, isError: false }),
}))
vi.mock('./use-agent-page-live', () => ({ useAgentPageLive: () => false }))
/** The task's shared history reads the network; the header tests render none. */
vi.mock('../task-history', () => ({ TaskHistoryProvider: ({ children }: { children: import('react').ReactNode }) => children }))
vi.mock('@/api/cockpit-task-tabs', async (original) => ({
  ...await original<typeof import('@/api/cockpit-task-tabs')>(),
  useCockpitTaskTabs: () => ({ tabGroups: [], hasArtifact: undefined }),
}))
vi.mock('../task-thread', () => ({ TaskThreadRoute: () => <p data-testid="session">session body</p> }))
vi.mock('../run-header', () => ({
  RunHeader: ({ run }: { run: { id: string } }) => <header data-testid="header">{run.id}</header>,
}))

import { TaskPreviewLayout } from './task-preview-layout'

const actEnvironment = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
let root: Root | undefined
let host: HTMLElement | undefined

afterEach(() => {
  root?.unmount()
  host?.remove()
  actEnvironment.IS_REACT_ACT_ENVIRONMENT = true
  vi.unstubAllGlobals()
})

function OpenTask() {
  const navigate = useNavigate()
  return <button type="button" onClick={() => navigate('/tasks/r1')}>Open task</button>
}

describe('the task header after a navigation (hearsay-tools/squawk#4755)', () => {
  it('shows when its chunk loads while the navigation renders the task page', async () => {
    // React's own scheduler, not act: act flushes a render to its end, so it never waits on the
    // gate mid-render and never replays it, which is what left the header empty.
    actEnvironment.IS_REACT_ACT_ENVIRONMENT = false
    vi.stubGlobal('matchMedia', (query: string) => ({ matches: /min-width/.test(query), media: query, addEventListener() {}, removeEventListener() {} }))
    host = document.body.appendChild(document.createElement('div'))
    root = createRoot(host)
    root.render(
      <MemoryRouter initialEntries={['/']}>
        <Routes>
          <Route path="/" element={<OpenTask />} />
          <Route path="/tasks/:id" element={<TaskPreviewLayout />}>
            <Route index />
          </Route>
        </Routes>
      </MemoryRouter>,
    )
    // bound: the first render of the start page.
    const open = await vi.waitFor(() => {
      const button = host?.querySelector('button')
      if (!button) throw new Error('the start page has not rendered')
      return button
    })
    // The router renders the task page in a transition. The header renders before the gate,
    // the gate waits on the header's chunk, and the chunk loads while React waits on it.
    open.click()

    // bound: the task page commits once the header's chunk has loaded, a few module turns.
    await vi.waitFor(() => expect(host?.querySelector('[data-testid="session"]')).not.toBeNull())
    expect(host.querySelector('[data-testid="header"]')?.textContent).toBe('r1')
  })
})
