import { QueryClientProvider } from '@tanstack/react-query'
import { cleanup, render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { createQueryClient } from '@/api/query-client'
import { BUNDLED_FEATURE_CAPABILITIES, seedHealthCapabilities } from '@/test/capabilities.testkit'
import { jsonResponse } from '@/test/fetch-routes'

import { project, snapshot } from './activity.testkit'
import { ActivityGate } from './activity-gate'
import { ProjectActivityRoute } from './activity-route'
import { GlobalActivityRoute } from './global-activity-route'

/** Every Activity topic subscription and live read the views start. */
const live = vi.hoisted(() => ({ topics: [] as string[], reads: [] as string[] }))
vi.mock('@/api/ws', async (original) => ({
  ...(await original<typeof import('@/api/ws')>()),
  subscribeTopic: (topic: string) => { live.topics.push(topic); return () => undefined },
}))
vi.mock('@/api/live-reads', async (original) => ({
  ...(await original<typeof import('@/api/live-reads')>()),
  subscribeLiveRead: (read: { path: string }) => { live.reads.push(read.path); return () => undefined },
}))

const fetchMock = vi.fn<typeof fetch>()
const activityRequests = () => fetchMock.mock.calls.map((call) => String(call[0])).filter((url) => url.includes('/workspace/activity'))
const { activity: _activity, ...WITHOUT_ACTIVITY } = BUNDLED_FEATURE_CAPABILITIES

beforeEach(() => {
  live.topics.length = 0
  live.reads.length = 0
  fetchMock.mockReset()
  vi.stubGlobal('fetch', fetchMock)
})
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

const VIEWS = [
  { name: 'project', entry: '/p/cezarion/activity', view: <ProjectActivityRoute /> },
  { name: 'global', entry: '/activity', view: <GlobalActivityRoute /> },
] as const

function renderGated(entry: string, view: React.ReactNode, health: 'pending' | object) {
  const client = createQueryClient()
  if (health !== 'pending') seedHealthCapabilities(client, health)
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[entry]}>
        <ActivityGate>{view}</ActivityGate>
      </MemoryRouter>
    </QueryClientProvider>,
  )
}

describe('ActivityGate (hearsay-tools/squawk#5313)', () => {
  it.each(VIEWS)('$name: waits for health without an Activity request or subscription', async ({ entry, view }) => {
    fetchMock.mockImplementation(() => new Promise<Response>(() => undefined)) // health never answers
    renderGated(entry, view, 'pending')
    expect(await screen.findByText('Loading activity…')).toBeTruthy()
    expect(activityRequests()).toEqual([])
    expect(live).toEqual({ topics: [], reads: [] })
  })

  it.each(VIEWS)('$name: renders Not Found with no Activity traffic when the feature is absent', async ({ entry, view }) => {
    fetchMock.mockImplementation(async () => jsonResponse({ capabilities: WITHOUT_ACTIVITY }))
    renderGated(entry, view, WITHOUT_ACTIVITY)
    expect(await screen.findByRole('heading', { name: 'Page not found' })).toBeTruthy()
    expect(activityRequests()).toEqual([])
    expect(live).toEqual({ topics: [], reads: [] })
  })

  it.each(VIEWS)('$name: mounts the view when health reports the feature', async ({ entry, view }) => {
    fetchMock.mockImplementation(async (input) => String(input).includes('/workspace/activity')
      ? jsonResponse(snapshot(project({ name: 'cezarion', tasks: [] })))
      : jsonResponse({ capabilities: BUNDLED_FEATURE_CAPABILITIES }))
    renderGated(entry, view, BUNDLED_FEATURE_CAPABILITIES)
    expect(await screen.findByRole('heading', { level: 1, name: /^Activity/ })).toBeTruthy()
    expect(screen.queryByRole('heading', { name: 'Page not found' })).toBeNull()
    expect(activityRequests().length).toBeGreaterThan(0)
  })
})
