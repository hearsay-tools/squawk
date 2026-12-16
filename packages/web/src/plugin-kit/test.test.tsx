import { cleanup, screen } from '@testing-library/react'
import { useLocation } from 'react-router'
import { afterEach, expect, it, vi } from 'vitest'
import { pluginApiRequest, useActiveProjectId, useCapabilityAvailability, useRunners } from './index'
import { createCockpitTestClient, cssRules, renderWithCockpitKit, seedCockpitTestState } from './test'

afterEach(() => { cleanup(); vi.unstubAllGlobals() })

it('seeds isolated query clients with the same keys as the cockpit', () => {
  const client = createCockpitTestClient()
  expect(client.getDefaultOptions().queries).toMatchObject({ retry: false, gcTime: 0 })
  seedCockpitTestState(client, {
    cockpitScreens: [], health: { version: 'test' }, runnerAvailability: { providers: [] },
    runnerModels: { demo: { models: [] } }, config: { agent: 'demo' }, workflows: { workflows: [] },
  })
  expect(client.getQueryData(['default', 'health'])).toMatchObject({ version: 'test', cockpitScreens: [] })
  expect(client.getQueryData(['workspace', 'models', 'demo'])).toEqual({ models: [] })
  expect(client.getQueryData(['workspace', 'providers', 'status'])).toEqual({ providers: [] })
  expect(client.getQueryData(['default', 'config'])).toEqual({ agent: 'demo' })
  expect(client.getQueryData(['default', 'workflows'])).toEqual({ workflows: [] })
  expect(createCockpitTestClient().getQueryCache().getAll()).toHaveLength(0)
})

it('scopes the router, hook data and request stub to the mounted screen', async () => {
  const fetch = vi.fn().mockResolvedValue(Response.json({ real: true }))
  vi.stubGlobal('fetch', fetch)
  function Probe() {
    return <p>{useActiveProjectId()} {useLocation().search} {useCapabilityAvailability('demo')} {useRunners().data?.runners.length}</p>
  }
  const handler = vi.fn().mockReturnValueOnce({ saved: true }).mockReturnValueOnce(Response.json({ error: 'gone' }, { status: 404 }))
  const view = renderWithCockpitKit(<Probe />, {
    projectId: 'one', initialEntries: ['/p/one/demo?q=a'], capabilities: { demo: true }, runners: { runners: [] }, onPluginApi: handler,
  })
  expect(screen.getByText('one ?q=a available 0')).toBeTruthy()
  await expect(pluginApiRequest('/demo', { method: 'POST', body: { id: 1 } })).resolves.toEqual({ saved: true })
  expect(handler).toHaveBeenCalledWith(expect.objectContaining({ url: '/api/v1/p/one/demo', method: 'POST', body: { id: 1 } }))
  await expect(pluginApiRequest('/demo')).rejects.toMatchObject({ status: 404 })
  expect(fetch).not.toHaveBeenCalled()
  view.unmount()
  await expect(pluginApiRequest('/demo')).resolves.toEqual({ real: true })
})

it('reads nested rules from raw CSS', () => {
  expect(cssRules('@media (width < 40rem) { .group { display: grid } }')).toEqual([
    { at: ['@media (width < 40rem)'], selector: '.group', declarations: { display: 'grid' } },
  ])
})
