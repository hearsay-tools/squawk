import { act, cleanup, render, screen } from '@testing-library/react'
import { MemoryRouter, Route, Routes } from 'react-router'
import { afterEach, describe, expect, it, vi } from 'vitest'

/** The header's module stays unloaded until the test releases it: a slow chunk on a cold load. */
const state = vi.hoisted(() => {
  let release!: () => void
  const held = new Promise<void>((resolve) => { release = resolve })
  return { held, release, sessionLoaded: false }
})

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
vi.mock('../task-thread', () => {
  state.sessionLoaded = true
  return { TaskThreadRoute: () => <p>session body</p> }
})
vi.mock('../run-header', async () => {
  await state.held
  return { RunHeader: ({ run }: { run: { id: string } }) => <header data-testid="header">{run.id}</header> }
})

import { TaskPreviewLayout } from './task-preview-layout'

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

function renderAt(path: string) {
  vi.stubGlobal('matchMedia', (query: string) => ({ matches: /min-width/.test(query), media: query, addEventListener() {}, removeEventListener() {} }))
  return render(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route path="/tasks/:id" element={<TaskPreviewLayout />}>
          <Route index />
          <Route path="changes" element={<p>changes body</p>} />
          <Route path="report" element={<p>report body</p>} />
        </Route>
      </Routes>
    </MemoryRouter>,
  )
}

/** Each pending promise and React's retry get a turn. */
async function settle() {
  for (let turn = 0; turn < 5; turn++) await act(async () => { await Promise.resolve() })
}

describe('the task header and the tab below it (hearsay-tools/squawk#4719)', () => {
  it('show together on a cold load: no tab shows before its header', async () => {
    // The full-screen report reader has no header, so it waits for none.
    renderAt('/tasks/r1/report')
    expect(await screen.findByText('report body')).toBeTruthy()
    cleanup()

    renderAt('/tasks/r1/changes')
    await settle()
    expect(screen.queryByText('changes body')).toBeNull()
    cleanup()

    renderAt('/tasks/r1')
    // bound: the mocked Session module loads in one import turn; it loads while the header waits.
    await vi.waitFor(() => expect(state.sessionLoaded).toBe(true))
    await settle()
    expect(screen.queryByText('session body')).toBeNull()

    state.release()
    expect(await screen.findByText('session body')).toBeTruthy()
    expect(screen.getByTestId('header').textContent).toBe('r1')
  })
})
