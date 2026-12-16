import { useInsertionEffect, type ReactElement, type ReactNode } from 'react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { render } from '@testing-library/react'
import { MemoryRouter, Route, Routes, type MemoryRouterProps } from 'react-router'
import { queryScope } from '@open-mercato/cezar-api-client/utils/project-scope'
import { ProjectScopeProvider } from '@/api/project-scope-context'
import { workspaceQueryKeys } from '@/api/query-keys'
import { runnersQueryKey } from '@/api/runners'
import { pluginTransport } from './plugin-api'

export { cssRules } from '@/test/css-rules'

export function createCockpitTestClient() {
  return new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0, staleTime: Infinity }, mutations: { retry: false, gcTime: 0 } } })
}

export interface CockpitTestState {
  projectId?: string
  capabilities?: Record<string, boolean>
  cockpitScreens?: readonly unknown[]
  health?: Record<string, unknown>
  runners?: unknown
  runnerModels?: Record<string, unknown>
  /** Provider status response. The cockpit derives availability from it and the runner registry. */
  runnerAvailability?: unknown
  config?: unknown
  workflows?: unknown
}

export function seedCockpitTestState(client: QueryClient, state: CockpitTestState) {
  const scope = state.projectId ?? queryScope()
  const { capabilities, cockpitScreens, health } = state
  if (capabilities || cockpitScreens || health) client.setQueryData([scope, 'health'], { capabilities, cockpitScreens, ...health })
  for (const key of ['config', 'workflows'] as const) {
    if (state[key] !== undefined) client.setQueryData([scope, key], state[key])
  }
  if (state.runners) client.setQueryData(runnersQueryKey, state.runners)
  for (const [runner, data] of Object.entries(state.runnerModels ?? {})) client.setQueryData(workspaceQueryKeys.models(runner), data)
  if (state.runnerAvailability) {
    client.setQueryData(workspaceQueryKeys.providerStatus, state.runnerAvailability)
    client.setQueryData(workspaceQueryKeys.agentProfiles, { profiles: [], selections: {} })
    client.setQueryData([scope, 'repo'], {})
  }
  return client
}

type Handler = (req: { url: string; method: string; body: unknown; signal: AbortSignal | null }) => unknown
const original = pluginTransport.request
const handlers = new Map<object, Handler>()

// Only intercept the kit transport. Core queries and global fetch keep their normal behavior.
function intercept(handler: Handler) {
  const token = {}
  handlers.set(token, handler)
  pluginTransport.request = async (url, init) => {
    const active = [...handlers.values()].at(-1)!
    const value = await active({ url, method: init?.method ?? 'GET', body: init?.body ? JSON.parse(String(init.body)) : undefined, signal: init?.signal ?? null })
    if (value instanceof Response) return value
    return value === undefined ? new Response(null, { status: 204 }) : Response.json(value)
  }
  return () => {
    handlers.delete(token)
    if (!handlers.size) pluginTransport.request = original
  }
}

export interface CockpitTestOptions extends CockpitTestState {
  initialEntries?: MemoryRouterProps['initialEntries']
  routes?: (ui: ReactNode) => ReactNode
  onPluginApi?: Handler
}

export function renderWithCockpitKit(ui: ReactElement, options: CockpitTestOptions = {}) {
  const { projectId, initialEntries, routes, onPluginApi } = options
  const queryClient = seedCockpitTestState(createCockpitTestClient(), options)
  function Wrapper({ children }: { children: ReactNode }) {
    useInsertionEffect(() => onPluginApi && intercept(onPluginApi), [])
    return (
      <QueryClientProvider client={queryClient}>
        <MemoryRouter initialEntries={initialEntries ?? [projectId ? `/p/${encodeURIComponent(projectId)}/` : '/']}>
          <ProjectScopeProvider projectId={projectId ?? null}>
            {routes ? routes(children) : projectId ? <Routes><Route path="/p/:projectId/*" element={children} /></Routes> : children}
          </ProjectScopeProvider>
        </MemoryRouter>
      </QueryClientProvider>
    )
  }
  return { ...render(ui, { wrapper: Wrapper }), queryClient }
}
