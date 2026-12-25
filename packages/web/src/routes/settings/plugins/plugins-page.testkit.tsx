import { QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { useSyncExternalStore, type ReactNode } from 'react'
import { MemoryRouter, useLocation } from 'react-router'
import type {
  PluginOperation, PluginOperationErrorCode, PluginOperationRequest, PluginOperationResult, PluginsInstalledResponse,
} from '@open-mercato/cezar-api-client/contract/plugin-management'
import type { PluginMarketplaceResponse } from '@open-mercato/cezar-api-client/contract/plugin-marketplace'
import { createQueryClient } from '@/api/query-client'
import { useHealth } from '@/api/queries'
import { Toaster } from '@/components/ui/toaster'
import { resetHostContextForTests } from '@/lib/host-context'
import { installApiRoutes, jsonResponse, pendingResponse, type InstalledApiRoutes } from '@/test/fetch-routes'
import { vi } from 'vitest'
import { marketplace, REPORTS, WEBHOOKS } from './marketplace.testkit'
import { NOTES } from './installed.testkit'
import { PluginsSection } from './plugins-section'

export const NOW = new Date('2026-12-25T10:00:00.000Z')

/** The management routes of a server that holds one operation. */
export class PluginServer {
  installed: PluginsInstalledResponse | Response = { plugins: [NOTES] }
  operation: PluginOperation | null = null
  marketplace: PluginMarketplaceResponse = marketplace([WEBHOOKS, REPORTS])
  /** The answer to the next start instead of an operation. */
  refusal: Response | null = null
  /** The answer to a read of the operation instead of it. */
  readFailure: Response | null = null
  /** Holds the answers to a read of the operation while it is set. */
  heldRead: Promise<void> | null = null
  /** Holds the answers to a read of the installed list while it is set. */
  heldList: Promise<void> | null = null
  readonly started: PluginOperationRequest[] = []
  private count = 0
  private health: ReturnType<typeof useHealth> | undefined
  private readonly healthReaders = new Set<() => void>()
  private routes: InstalledApiRoutes | undefined

  /** Install the routes. `admin`: `settingsAdmin` of this cockpit. */
  listen(capabilities: { settingsAdmin?: boolean; remoteSettingsAdmin?: boolean } = { settingsAdmin: true }): this {
    vi.useFakeTimers({ now: NOW })
    sessionStorage.clear()
    this.allow(capabilities)
    const subscribe = (read: () => void) => { this.healthReaders.add(read); return () => this.healthReaders.delete(read) }
    vi.mocked(useHealth).mockImplementation(() => useSyncExternalStore(subscribe, () => this.health!))
    this.routes = installApiRoutes([
      { method: 'GET', path: /\/plugins\/marketplace/, respond: () => jsonResponse(this.marketplace) },
      { method: 'GET', path: /\/plugins\/installed$/, respond: () => this.list() },
      { method: 'GET', path: /\/plugins\/operations\/current$/, respond: () => this.read() },
      { method: 'POST', path: /\/plugins\/operations$/, respond: ({ body }) => this.start(body as PluginOperationRequest) },
    ], { unmatched: pendingResponse })
    return this
  }

  /** Change what this cockpit may do. */
  allow(capabilities: { settingsAdmin?: boolean; remoteSettingsAdmin?: boolean }): void {
    this.health = { data: { version: '0.20.0', capabilities } } as ReturnType<typeof useHealth>
    act(() => this.healthReaders.forEach(read => read()))
  }

  close(): void {
    cleanup()
    vi.useRealTimers()
    vi.unstubAllGlobals()
    vi.resetAllMocks()
    this.routes?.restore()
    resetHostContextForTests()
  }

  get requests(): string[] {
    return (this.routes?.requests ?? []).filter(({ url }) => url.includes('/plugins')).map(({ method, url }) => `${method} ${url.replace(/^.*\/plugins/, '/plugins')}`)
  }

  /** An operation that `request` started, here or in another tab. */
  run(request: PluginOperationRequest): PluginOperation {
    this.count += 1
    this.operation = { state: 'running', id: `00000000-0000-4000-8000-${String(this.count).padStart(12, '0')}`, request, startedAt: new Date().toISOString() }
    return this.operation
  }

  succeed(result: PluginOperationResult): void {
    const { id, request, startedAt } = this.operation!
    this.operation = { state: 'succeeded', id, request, startedAt, endedAt: new Date().toISOString(), result }
  }

  fail(code: PluginOperationErrorCode, text: string, message?: string): void {
    const { id, request, startedAt } = this.operation!
    this.operation = { state: 'failed', id, request, startedAt, endedAt: new Date().toISOString(), error: { code, text, ...(message === undefined ? {} : { message }) } }
  }

  private async list(): Promise<Response> {
    const answer = this.installed instanceof Response ? this.installed.clone() : jsonResponse(this.installed)
    await this.heldList
    return answer
  }

  private async read(): Promise<Response> {
    const answer = this.readFailure?.clone() ?? jsonResponse(this.operation)
    await this.heldRead
    return answer
  }

  private start(request: PluginOperationRequest): Response {
    this.started.push(request)
    const refusal = this.refusal
    this.refusal = null
    return refusal ?? jsonResponse(this.run(request), 202)
  }
}

export const settle = (ms = 0) => act(() => vi.advanceTimersByTimeAsync(ms))
/** Long enough for the next read of a running operation. */
export const nextRead = () => settle(1_100)

function Address() {
  const { pathname, search } = useLocation()
  return <output data-testid="address">{pathname + search}</output>
}
export const address = () => screen.getByTestId('address').textContent

export async function openPlugins(path = '/settings/global/plugins', extra: ReactNode = null) {
  const client = createQueryClient()
  client.setDefaultOptions({ queries: { ...client.getDefaultOptions().queries, retry: false } })
  render(<QueryClientProvider client={client}><MemoryRouter initialEntries={[path]}><PluginsSection /><Address />{extra}</MemoryRouter><Toaster /></QueryClientProvider>)
  await settle()
  return client
}

export const button = (name: string | RegExp) => screen.getByRole('button', { name })
export const press = async (name: string | RegExp) => { fireEvent.click(button(name)); await settle() }
export const isOff = (name: string | RegExp) => button(name).getAttribute('aria-disabled') === 'true'
/** The texts that describe a control. */
export const describedBy = (element: HTMLElement) =>
  (element.getAttribute('aria-describedby') ?? '').split(' ').map(id => document.getElementById(id)?.textContent ?? '').join(' ').trim()
export const dialog = () => screen.getByRole('dialog')
export const inDialog = () => within(dialog())
export const status = () => document.getElementById('plugin-operation-status')!.textContent
export const plugin = (id: string) => document.querySelector<HTMLElement>(`[data-slot="installed-plugin"][data-plugin="${id}"]`)!

/** Review `source` through the field for a name or URL. */
export async function reviewSource(source: string) {
  if (!screen.queryByRole('textbox', { name: 'npm package name or GitHub URL' })) await press('Install from a name or URL')
  fireEvent.change(screen.getByRole('textbox', { name: 'npm package name or GitHub URL' }), { target: { value: source } })
  await press('Review')
}
