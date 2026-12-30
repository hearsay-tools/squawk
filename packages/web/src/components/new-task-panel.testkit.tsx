import { QueryClientProvider, type QueryClient } from '@tanstack/react-query'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import type { ReactNode } from 'react'
import { BrowserRouter, Route, Routes, useNavigate, useParams, type NavigateFunction } from 'react-router'
import { afterEach, beforeEach, expect, vi } from 'vitest'

import { createQueryClient } from '@/api/query-client'
import { workspaceQueryKeys } from '@/api/query-keys'
import { ProjectScopeProvider } from '@/api/project-scope-context'
import { AppShell } from '@/components/app-shell'
import { CommandPalette } from '@/components/command-palette'
import { ThemeProvider } from '@/components/theme-provider'
import { ProjectRouteMatcherContext } from '@/lib/project-route-matcher'
import { matchProjectRoute } from '@/routes'
import { resetToasts, Toaster } from '@/components/ui/toaster'
import { newTaskContentKey, readNewTaskContent } from '@/lib/new-task-content'
import type { NewTaskItem } from '@/lib/new-task-item'
import { NewTaskPanelRouter, useNewTaskPanelNavigation, type NewTaskPanelNavigation } from '@/lib/new-task-panel'
import { DESKTOP_MEDIA_QUERY } from '@/lib/use-desktop'
import { NewTaskPanelForm, NewTaskRoute } from '@/routes/new-task'
import { resetDraft } from '@/routes/new-task-draft'
import { LocationProbe, requests, serve, textarea } from '@/routes/new-task.testkit'

const project = (id: string) => ({ id, name: `${id} name`, root: `/${id}`, status: 'ok' })
export const PROJECTS = { bootProject: 'acme', projects: [project('acme'), project('other')] }

/** Navigate as a page does. */
export let go: NavigateFunction
let navigation: NewTaskPanelNavigation | null
/** Open the panel as the button of an issue or a pull request does. */
export const openItem = (projectId: string, item: NewTaskItem) => act(() => { navigation!.open(projectId, item) })
let width = 1440
export const setWidth = (px: number) => { width = px }

function Page({ name }: { name: string }) {
  go = useNavigate()
  navigation = useNewTaskPanelNavigation()
  return <><h1>{name}</h1><button type="button">On the page</button></>
}

function Scoped({ children }: { children: ReactNode }) {
  const { projectId = '' } = useParams()
  return <ProjectScopeProvider key={projectId} projectId={projectId}>{children}</ProjectScopeProvider>
}

export let client: QueryClient

/** `usr` is the state of the history entry: with a panel in it, this is a reload. */
export async function open(at = '/p/acme/needs-you', usr: unknown = null) {
  window.history.pushState({ usr, key: 'page', idx: 0 }, '', at)
  client = createQueryClient()
  render(
    <QueryClientProvider client={client}>
      <BrowserRouter>
        <NewTaskPanelRouter>
          <AppShell newTaskForm={NewTaskPanelForm}>
            <Routes>
              <Route path="/p/:projectId/new" element={<Scoped><NewTaskRoute /><Page name="Full page" /></Scoped>} />
              <Route path="/p/:projectId/*" element={<Scoped><Page name="Project page" /></Scoped>} />
              <Route path="*" element={<Page name="All projects page" />} />
            </Routes>
          </AppShell>
          <ThemeProvider>
            <ProjectRouteMatcherContext.Provider value={matchProjectRoute}>
              <CommandPalette />
            </ProjectRouteMatcherContext.Provider>
          </ThemeProvider>
          <LocationProbe />
          <Toaster />
        </NewTaskPanelRouter>
      </BrowserRouter>
    </QueryClientProvider>,
  )
  await waitFor(() => expect(requests.some(({ url }) => url === '/api/v1/projects')).toBe(true))
  await act(async () => {})
}

export const newTaskButton = () => within(document.querySelector('[data-slot="station-bar"]') as HTMLElement).getByRole('link', { name: 'New task' })
export const panel = () => document.querySelector<HTMLElement>('[data-slot="new-task-panel"]')
export const ready = () => waitFor(() => expect(textarea().disabled).toBe(false))

export async function openPanelLocked() {
  fireEvent.click(newTaskButton())
  await waitFor(() => expect(textarea().readOnly).toBe(true))
}

export async function openPanel() {
  // On All projects, New task opens the full page until the list names its project.
  await waitFor(() => expect(client.getQueryData(workspaceQueryKeys.projects)).toBeDefined())
  newTaskButton().focus()
  fireEvent.click(newTaskButton())
  await waitFor(() => expect(panel()).not.toBeNull())
  await ready()
}

export const closed = () => waitFor(() => expect(panel()).toBeNull())
export async function closePanel() {
  fireEvent.click(screen.getByRole('button', { name: 'Close' }))
  await closed()
}

export const type = (text: string) => fireEvent.change(textarea(), { target: { value: text } })
export const paste = (name = 'notes.txt', mediaType = 'text/plain') => fireEvent.paste(textarea(), {
  clipboardData: { items: [{ kind: 'file', getAsFile: () => new File(['notes'], name, { type: mediaType }) }] },
})
export const fileNames = () => readNewTaskContent(newTaskContentKey('acme')).attachments.map(({ name }) => name)
export const attached = () => screen.queryByRole('button', { name: 'Remove notes.txt' })
export async function fill() {
  type('Fix the header')
  paste()
  await waitFor(() => expect(attached()).not.toBeNull())
}
/** From a text in the prompt to the reviewed plan. */
export async function reviewPlan() {
  fireEvent.click(screen.getByRole('radio', { name: 'Plan first' }))
  fireEvent.click(screen.getByRole('button', { name: 'Plan task' }))
  return screen.findByText('Proposed chain')
}
export const startPlan = () => fireEvent.click(document.querySelector('[data-slot="plan-start"]') as HTMLElement)
export const start = () => fireEvent.click(screen.getByRole('button', { name: 'Start task' }))
export const starts = () => requests.filter(({ method, url }) => method === 'POST' && url.endsWith('/runs'))
export const refusal = (error: string) => new Response(JSON.stringify({ error }), { status: 503, headers: { 'content-type': 'application/json' } })
/** An answer whose body ends with an error of the network. */
export const brokenAnswer = (status: number) => new Response(new ReadableStream({ start: (body) => body.error(new TypeError('network error')) }), { status })
export const started = () => waitFor(() => expect(starts().length).toBeGreaterThan(0))

/** The hooks of a test file of the panel. The tests are in more files, because one would be over the
 *  time limit of a file (docs/sdlc/ci.md, Per-file duration limits). */
export function setUpPanel() {
  beforeEach(() => {
    width = 1440
    resetDraft()
    Element.prototype.scrollIntoView = vi.fn()
    vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
    vi.stubGlobal('matchMedia', (query: string) => ({
      matches: query === DESKTOP_MEDIA_QUERY ? width >= 768 : query.startsWith('(min-width:') && width >= Number(/\d+/.exec(query)?.[0]),
      addEventListener: () => {}, removeEventListener: () => {},
    }))
    serve({ scoped: true, projects: PROJECTS })
  })
  afterEach(() => {
    cleanup()
    resetToasts()
    resetDraft()
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })
}
