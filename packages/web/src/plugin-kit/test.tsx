import { useInsertionEffect, type ReactElement, type ReactNode } from 'react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { render } from '@testing-library/react'
import { MemoryRouter, Route, Routes, type MemoryRouterProps } from 'react-router'
import { getApiScope, queryScope } from '@open-mercato/cezar-api-client/utils/project-scope'
import { ProjectScopeProvider } from '@/api/project-scope-context'
import { workspaceQueryKeys } from '@/api/query-keys'
import { runnersQueryKey } from '@/api/runners'
import { addApiTransportInterceptor, markTransportPassthroughError, UnhandledApiRequestError } from '@/api/transport'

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
  if (capabilities || cockpitScreens || health) client.setQueryData(workspaceQueryKeys.health, { capabilities, cockpitScreens, ...health })
  for (const key of ['config', 'workflows'] as const) {
    if (state[key] !== undefined) client.setQueryData([scope, key], state[key])
  }
  if (state.runners) client.setQueryData(runnersQueryKey, state.runners)
  for (const [runner, data] of Object.entries(state.runnerModels ?? {})) client.setQueryData(workspaceQueryKeys.models(runner, null, state.projectId ?? getApiScope()), data)
  if (state.runnerAvailability) {
    client.setQueryData(workspaceQueryKeys.providerStatus, state.runnerAvailability)
    client.setQueryData(workspaceQueryKeys.agentProfiles, { profiles: [], selections: {} })
    client.setQueryData([scope, 'repo'], {})
  }
  return client
}

type Handler = (req: { url: string; method: string; body: unknown; signal: AbortSignal | null }) => unknown
let mounts = 0
let intercepted = false

// pluginApiRequest is a standalone function. A stub cannot infer which React root called it.
function mountTransport(handler?: Handler) {
  mounts++
  if (!handler) return () => { mounts-- }
  intercepted = true
  const remove = addApiTransportInterceptor(async (req, next) => {
    if (req.channel !== 'plugin') return next()
    const method = req.init?.method ?? 'GET'
    const body = req.init?.body ? JSON.parse(String(req.init.body)) : undefined
    let value: unknown
    try {
      value = await handler({ url: req.url, method, body, signal: req.init?.signal ?? null })
    } catch (err) {
      throw markTransportPassthroughError(err)
    }
    if (value === undefined) throw new UnhandledApiRequestError(`Unhandled plugin request: ${method} ${req.url}`)
    return value instanceof Response ? value : Response.json(value)
  })
  return () => {
    remove()
    intercepted = false
    mounts--
  }
}

export interface CockpitTestOptions extends CockpitTestState {
  initialEntries?: MemoryRouterProps['initialEntries']
  routes?: (ui: ReactNode) => ReactNode
  /** Requires an exclusive mount. Return an explicit Response for 204; undefined fails the request. */
  onPluginApi?: Handler
}

export function renderWithCockpitKit(ui: ReactElement, options: CockpitTestOptions = {}) {
  const { projectId, initialEntries, routes, onPluginApi } = options
  if (intercepted || (mounts && onPluginApi)) throw new Error('Unmount the previous cockpit render before sharing a test with onPluginApi')
  const queryClient = seedCockpitTestState(createCockpitTestClient(), options)
  function Wrapper({ children }: { children: ReactNode }) {
    useInsertionEffect(() => mountTransport(onPluginApi), [])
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

export { SettingsDraftScope } from '@/routes/settings/settings-save-bar'
export { hasUnsentInput, trackTyping } from '@/lib/version-reload'
