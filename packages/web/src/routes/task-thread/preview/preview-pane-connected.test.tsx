import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { PreviewServer, RunEvent } from '@open-mercato/cezar-api-client'
import type { PreviewHandlers } from '@/api/preview-socket'

const history = vi.hoisted(() => ({ events: [] as unknown[] }))

vi.mock('@/api/preview-socket', async () => ({
  ...(await vi.importActual<typeof import('@/api/preview-socket')>('@/api/preview-socket')),
  connectPreview: vi.fn((_scope: unknown, handlers: PreviewHandlers) => {
    handlers.onTransport('connecting')
    return { send: vi.fn(), close: vi.fn() }
  }),
}))

vi.mock('@/api/run-history', () => ({ useRunHistory: () => ({ visibleEvents: history.events as RunEvent[], currentEvents: history.events as RunEvent[] }) }))

vi.mock('@/lib/project-router', async () => {
  const actual = await vi.importActual<typeof import('@/lib/project-router')>('@/lib/project-router')
  return { ...actual, useActiveProjectId: () => 'default' }
})

import { ConnectedPreviewPane } from './preview-pane-connected'

const web: PreviewServer = {
  port: 5173,
  command: 'npm run dev -- --port 5173',
  cwd: 'apps/web',
  label: 'web',
  registeredAt: '2026-10-02T10:00:00.000Z',
  answeredAtRegistration: false,
}

beforeEach(() => {
  // The server cards show ages: the clock sits just after the fixture events.
  vi.useFakeTimers({ now: Date.parse('2026-10-02T10:05:00.000Z'), toFake: ['Date'] })
  history.events = []
  vi.stubGlobal('matchMedia', (query: string) => ({ matches: /min-width/.test(query), media: query, addEventListener() {}, removeEventListener() {} }))
})

afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

/** The pane as the task layout mounts it on the Preview tab: wired to the task's history. */
describe('ConnectedPreviewPane', () => {
  it('feeds the live server states from the task history to the pane', async () => {
    const storybook = { ...web, port: 6006, label: 'storybook' }
    history.events = [
      { seq: 1, ts: '2026-10-02T09:00:00.000Z', type: 'preview.server-registered', server: web },
      { seq: 2, ts: '2026-10-02T09:00:01.000Z', type: 'preview.server-registered', server: storybook },
      { seq: 3, ts: '2026-10-02T09:01:00.000Z', type: 'preview.server-state', port: 5173, state: 'exited', exitCode: 1 },
    ]
    const run = { id: 'r1', worktreePath: '/w', previewServers: [web, storybook] } as never
    render(<ConnectedPreviewPane run={run} servers={[web, storybook]} onClose={() => undefined} />)
    expect(await screen.findByText('exited · code 1')).toBeTruthy()
    expect(screen.getByText('registered · not started')).toBeTruthy()
  })

  it("feeds the agent's page from the task history to the pane (hearsay-tools/cezarion#784)", async () => {
    history.events = [{ seq: 1, ts: '2026-10-02T09:00:00.000Z', type: 'preview.agent-browser', state: 'connected' }]
    const run = { id: 'r1', worktreePath: '/w', previewServers: [] } as never
    render(<ConnectedPreviewPane run={run} servers={[]} onClose={() => undefined} />)
    expect(await screen.findByRole('button', { name: "Open the agent's page" })).toBeTruthy()
  })
})
