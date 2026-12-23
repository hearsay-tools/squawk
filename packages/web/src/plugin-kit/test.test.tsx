import { cleanup, screen } from '@testing-library/react'
import { useLocation } from 'react-router'
import { afterEach, expect, it, vi } from 'vitest'
import { setApiScope } from '@open-mercato/cezar-api-client/utils/project-scope'
import { setApiTransport, type ApiTransport } from '@/api/transport'
import { pluginApiRequest, useActiveProjectId, useCapabilityAvailability, useRunners } from './index'
import { createCockpitTestClient, cssRules, renderWithCockpitKit, seedCockpitTestState, type CockpitTestOptions, type CockpitTestState } from './test'
import * as testKit from './test'
import type * as published from './test-public'

afterEach(() => { cleanup() })

it('seeds isolated query clients with the same keys as the cockpit', () => {
  const client = createCockpitTestClient()
  expect(client.getDefaultOptions().queries).toMatchObject({ retry: false, gcTime: 0 })
  seedCockpitTestState(client, {
    cockpitScreens: [], health: { version: 'test' }, runnerAvailability: { providers: [] },
    runnerModels: { demo: { models: [] } }, config: { agent: 'demo' }, workflows: { workflows: [] },
  })
  expect(client.getQueryData(['workspace', 'health'])).toMatchObject({ version: 'test', cockpitScreens: [] })
  expect(client.getQueryData(['workspace', 'models', 'demo', null, null])).toEqual({ models: [] })
  expect(client.getQueryData(['workspace', 'providers', 'status'])).toEqual({ providers: [] })
  expect(client.getQueryData(['default', 'config'])).toEqual({ agent: 'demo' })
  expect(client.getQueryData(['default', 'workflows'])).toEqual({ workflows: [] })
  expect(createCockpitTestClient().getQueryCache().getAll()).toHaveLength(0)
})

it('seeds runner models for the project mounted at seed time', () => {
  const client = createCockpitTestClient()
  setApiScope('mounted')
  try {
    seedCockpitTestState(client, { runnerModels: { demo: { models: [] } } })
  } finally {
    setApiScope(null)
  }
  expect(client.getQueryData(['workspace', 'models', 'demo', null, 'mounted'])).toEqual({ models: [] })
})

it('scopes the router, hook data and request stub to the mounted screen', async () => {
  const transport = vi.fn<ApiTransport>().mockResolvedValue(Response.json({ real: true }))
  setApiTransport(transport)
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
  expect(transport).not.toHaveBeenCalled()
  view.unmount()
  await expect(pluginApiRequest('/demo')).resolves.toEqual({ real: true })
})

it('reads nested rules from raw CSS', () => {
  expect(cssRules('@media (width < 40rem) { .group { display: grid } }')).toEqual([
    { at: ['@media (width < 40rem)'], selector: '.group', declarations: { display: 'grid' } },
  ])
})

it('requires an explicit 204 response instead of accepting an unhandled request', async () => {
  const onPluginApi = vi.fn().mockResolvedValueOnce(undefined).mockResolvedValueOnce(new Response(null, { status: 204 }))
    .mockRejectedValueOnce('offline')
  renderWithCockpitKit(<div />, { onPluginApi })
  await expect(pluginApiRequest('/missing')).rejects.toThrow('Unhandled plugin request: GET /api/v1/p/default/missing')
  await expect(pluginApiRequest('/done')).resolves.toBeUndefined()
  await expect(pluginApiRequest('/primitive')).rejects.toBe('offline')
})

it('requires exclusive use of the shared transport and releases it on unmount and cleanup', async () => {
  const options = { onPluginApi: () => 'first' }
  const first = renderWithCockpitKit(<div />, options)
  expect(() => renderWithCockpitKit(<div />, { onPluginApi: () => 'second' })).toThrow(/onPluginApi/)
  expect(() => renderWithCockpitKit(<div />)).toThrow(/onPluginApi/)
  await expect(pluginApiRequest('/demo')).resolves.toBe('first')
  first.unmount()
  const plain = renderWithCockpitKit(<div />)
  renderWithCockpitKit(<div />)
  plain.unmount()
  expect(() => renderWithCockpitKit(<div />, options)).toThrow(/onPluginApi/)
  cleanup()
  renderWithCockpitKit(<div />, options)
  await expect(pluginApiRequest('/demo')).resolves.toBe('first')
})

type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false

it('implements every published test kit declaration', () => {
  const surface: typeof import('./test-public') = testKit
  expect(Object.keys(surface)).toEqual(expect.arrayContaining(['SettingsDraftScope', 'cssRules', 'hasUnsentInput', 'renderWithCockpitKit', 'seedCockpitTestState', 'trackTyping']))
  expect(true satisfies Same<published.CockpitTestOptions, CockpitTestOptions>).toBe(true)
  expect(true satisfies Same<published.CockpitTestState, CockpitTestState>).toBe(true)
  expect(true satisfies Same<typeof published.hasUnsentInput, typeof testKit.hasUnsentInput>).toBe(true)
  expect(true satisfies Same<typeof published.trackTyping, typeof testKit.trackTyping>).toBe(true)
})
