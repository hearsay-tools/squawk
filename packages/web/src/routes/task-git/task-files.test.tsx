import { RUN_STATUS, STEP_KIND, STEP_STATUS } from '@open-mercato/cezar-api-client/contract/test-factories.testkit'
import { QueryClientProvider, type QueryClient } from '@tanstack/react-query'
import { useLayoutEffect, useRef, type ReactNode } from 'react'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter, Route, Routes, useLocation, useNavigate, useNavigationType } from 'react-router'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { createQueryClient } from '@/api/query-client'
import type { ApiRun, HealthResponse, WorktreeEntry } from '@open-mercato/cezar-api-client'

import { clearFilesViewMemory } from './files-view-memory'
import { TaskReportRoute } from './report-reader'
import { resetSelectedFiles, selectedFile, setSelectedFile } from './selected-file'
import { TaskFilesRoute } from './task-files'
import { TaskPreviewLayout } from '../task-thread/preview/task-preview-layout'

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  clearFilesViewMemory()
  resetSelectedFiles()
})

// ---- fixtures --------------------------------------------------------------------------------

const RUN: ApiRun = {
  id: 'r1',
  title: 'do the thing plz',
  titleSummary: 'Do the thing',
  workflow: 'quick-task',
  task: 'Summarize what this project does.',
  status: RUN_STATUS.review,
  createdAt: '2026-07-15T08:00:00.000Z',
  tokensUsed: 0,
  archived: false,
  worktreePath: '/tmp/wt/r1',
  branch: 'cez/abc12345',
  baseBranch: 'main',
  steps: [
    { id: 'task', name: 'Do the task', kind: STEP_KIND.agent, status: STEP_STATUS.done, iterations: 1, tokensUsed: 0, sessionId: 's-1' },
  ],
}

const HEALTH: HealthResponse = {
  version: '0.0.0-test',
  projects: [],
  bootProject: 'default',
  plugins: { loaded: [], failed: [] },
  repoRoot: '/repo',
  repo: { root: '/repo', branch: 'main', remote: 'git@github.com:acme/demo.git' },
  checks: [],
  defaultRunner: 'claude',
  forge: { kind: 'github', available: true },
  capabilities: { localHandoff: true, settingsAdmin: true, remoteSettingsAdmin: false, tokenMetrics: true, tokenUsageMetrics: true, costMetrics: true, automations: false, preview: false },
}

/** The worktree the stub serves: a root with one lazy directory and every preview kind. */
const ROOT: WorktreeEntry = {
  type: 'dir',
  path: '',
  entries: [
    { name: 'src', type: 'dir' },
    { name: 'big.txt', type: 'file', size: 900_000 },
    { name: 'blob.dat', type: 'file', size: 4096 },
    { name: 'hello.ts', type: 'file', size: 27 },
    { name: 'logo.png', type: 'file', size: 2048 },
  ],
}

const FILES: Record<string, WorktreeEntry> = {
  src: { type: 'dir', path: 'src', entries: [{ name: 'nested.md', type: 'file', size: 8 }] },
  'src%2Fnested.md': { type: 'file', path: 'src/nested.md', size: 8, binary: false, tooLarge: false, content: '# hello\n' },
  'hello.ts': { type: 'file', path: 'hello.ts', size: 27, binary: false, tooLarge: false, content: "export const hi = 'world'\n" },
  'logo.png': { type: 'file', path: 'logo.png', size: 2048, binary: true, tooLarge: false },
  'big.txt': { type: 'file', path: 'big.txt', size: 900_000, binary: false, tooLarge: true },
  'blob.dat': { type: 'file', path: 'blob.dat', size: 4096, binary: true, tooLarge: false },
  'huge.html': { type: 'file', path: 'huge.html', size: 900_000, binary: false, tooLarge: true },
  'report.html': { type: 'file', path: 'report.html', size: 22, binary: false, tooLarge: false, content: '<h1>Quarterly</h1>' },
}

/** A published artifact; its date is only displayed. */
const SNAPSHOT = { id: 'report', name: 'decision.txt', createdAt: '2026-09-23T00:00:00Z', size: 8 }

const jsonResponse = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })

/** Fetch stub in the house style (task-changes.test.tsx): records requests, serves the run,
 *  health and worktree fixtures, and lets a test override specific `METHOD path` keys. */
function stubFetch(overrides: Record<string, () => Response> = {}): string[] {
  const sent: string[] = []
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init: RequestInit = {}) => {
      const path = String(input)
      const method = init.method ?? 'GET'
      sent.push(`${method} ${path}`)
      const override = overrides[`${method} ${path}`]
      if (override) return override()
      if (method === 'GET' && path === '/api/v1/runs/r1') return jsonResponse(RUN)
      if (method === 'GET' && path === '/api/v1/health') return jsonResponse(HEALTH)
      if (method === 'GET' && path === '/api/v1/runs/r1/files?path=') return jsonResponse(ROOT)
      if (method === 'GET' && path === '/api/v1/runs/r1/artifacts') return jsonResponse({ artifacts: [] })
      const linkedMatch = /^\/api\/v1\/runs\/r1\/file-link\?path=(.+)$/.exec(path)
      if (method === 'GET' && linkedMatch && FILES[linkedMatch[1]!]) {
        const entry = FILES[linkedMatch[1]!]!
        return jsonResponse(entry.type === 'dir' ? { type: 'unavailable', path: entry.path, reason: 'Choose a file inside this directory.' } : { ...entry, source: 'worktree' })
      }
      const filesMatch = /^\/api\/v1\/runs\/r1\/files\?path=(.+)$/.exec(path)
      if (method === 'GET' && filesMatch && FILES[filesMatch[1]!]) return jsonResponse(FILES[filesMatch[1]!])
      return jsonResponse({ error: `unstubbed: ${path}` }, 404)
    }),
  )
  return sent
}

function HistoryBack() {
  const navigate = useNavigate()
  return <button onClick={() => void navigate(-1)}>History Back</button>
}

function GoToReader() {
  const navigate = useNavigate()
  return <button onClick={() => void navigate('/tasks/r1/report?path=report.html')}>Go to reader</button>
}

/** The shell's scroller, with its reset on every pathname change (AppShell's layout effect). */
function ShellMain({ children }: { children: ReactNode }) {
  const { pathname } = useLocation()
  const main = useRef<HTMLElement>(null)
  useLayoutEffect(() => { if (main.current) main.current.scrollTop = 0 }, [pathname])
  return <main ref={main} data-slot="main">{children}</main>
}

/** A pane that scrolls on its own (the task page's side pane), reset like the shell's main. */
function SidePane({ children }: { children: ReactNode }) {
  const { pathname } = useLocation()
  const pane = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => { if (pane.current) pane.current.scrollTop = 0 }, [pathname])
  return <div ref={pane} data-slot="side-pane" data-scroll-root style={{ paddingTop: '16px' }}>{children}</div>
}

function renderFilesRoute(search = '', { reader = <p>reader</p>, sidePane = false }: { reader?: ReactNode; sidePane?: boolean } = {}): QueryClient {
  const client = createQueryClient()
  const routes = <Routes>
    <Route path="/tasks/:id/files" element={<TaskFilesRoute />} />
    <Route path="/tasks/:id/report" element={reader} />
  </Routes>
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[`/tasks/r1/files${search}`]}>
        <HistoryBack />
        <GoToReader />
        <ShellMain>
          {sidePane ? <SidePane>{routes}</SidePane> : routes}
        </ShellMain>
      </MemoryRouter>
    </QueryClientProvider>,
  )
  return client
}

const pane = () => document.querySelector<HTMLElement>('[data-slot="files-tree-pane"]')!
const mainPane = () => document.querySelector<HTMLElement>('[data-slot="main"]')!
function scrollTo(element: HTMLElement, top: number) {
  element.scrollTop = top
  fireEvent.scroll(element)
}
async function toReaderAndBack() {
  fireEvent.click(screen.getByRole('button', { name: 'Go to reader' }))
  await screen.findByText('reader')
  fireEvent.click(screen.getByRole('button', { name: 'History Back' }))
}

const treeButton = (slot: string, path: string) =>
  document.querySelector(`[data-slot="${slot}"][data-path="${path}"]`) as HTMLButtonElement | null

async function openFile(path: string) {
  await waitFor(() => expect(treeButton('files-file', path)).not.toBeNull())
  fireEvent.click(treeButton('files-file', path)!)
}

// ---- the route -------------------------------------------------------------------------------

describe('the Files tab route', () => {
  it('draws a single-child folder chain as one row that lists its deepest folder', async () => {
    const sent = stubFetch({
      'GET /api/v1/runs/r1/files?path=': () => jsonResponse({ ...ROOT, entries: [{ name: 'packages', type: 'dir', chain: 'packages/web/src' }] }),
      'GET /api/v1/runs/r1/files?path=packages%2Fweb%2Fsrc': () =>
        jsonResponse({ type: 'dir', path: 'packages/web/src', entries: [{ name: 'a-very-long-component-name.test.tsx', type: 'file', size: 3 }] }),
    })
    renderFilesRoute()

    const chain = await waitFor(() => { const dir = treeButton('files-dir', 'packages/web/src'); expect(dir).not.toBeNull(); return dir! })
    expect(chain.textContent).toBe('packages/web/src')
    fireEvent.click(chain)
    const file = await waitFor(() => { const row = treeButton('files-file', 'packages/web/src/a-very-long-component-name.test.tsx'); expect(row).not.toBeNull(); return row! })
    // The name's extension sits in its own part, outside the truncating stem.
    const name = file.querySelector<HTMLElement>('[data-slot="middle-truncated-name"]')!
    expect(name.lastElementChild?.textContent).toBe('.test.tsx')
    expect(name.title).toBe('packages/web/src/a-very-long-component-name.test.tsx')
    // The chain's middle folders are never listed on their own.
    expect(sent).not.toContain('GET /api/v1/runs/r1/files?path=packages')
    expect(sent).not.toContain('GET /api/v1/runs/r1/files?path=packages%2Fweb')
  })

  it('reopens the tree where it was on Back from the reader: same folders open, same pane scroll', async () => {
    stubFetch()
    renderFilesRoute('?path=hello.ts')
    fireEvent.click(await waitFor(() => { const dir = treeButton('files-dir', 'src'); expect(dir).not.toBeNull(); return dir! }))
    await waitFor(() => expect(treeButton('files-file', 'src/nested.md')).not.toBeNull())
    scrollTo(pane(), 120)
    scrollTo(mainPane(), 300)
    await toReaderAndBack()
    await waitFor(() => expect(treeButton('files-file', 'src/nested.md')).not.toBeNull())
    expect(treeButton('files-dir', 'src')!.dataset.state).toBe('open')
    await waitFor(() => expect(pane().scrollTop).toBe(120))
    // The shell resets its scroller on the pathname change; the Files return still wins.
    await waitFor(() => expect(mainPane().scrollTop).toBe(300))
  })

  it('keeps each history entry\'s tree: a file picked just before the reader returns as it was', async () => {
    stubFetch()
    renderFilesRoute('?path=hello.ts')
    fireEvent.click(await waitFor(() => { const dir = treeButton('files-dir', 'src'); expect(dir).not.toBeNull(); return dir! }))
    await waitFor(() => expect(treeButton('files-file', 'src/nested.md')).not.toBeNull())
    scrollTo(pane(), 50)
    await openFile('logo.png') // a new history entry, with no scroll of its own
    await waitFor(() => expect(document.querySelector('[data-slot="file-preview-image"]')).not.toBeNull())
    await toReaderAndBack()
    await waitFor(() => expect(document.querySelector('[data-slot="file-preview-image"]')).not.toBeNull())
    expect(treeButton('files-dir', 'src')!.dataset.state).toBe('open')
    await waitFor(() => expect(pane().scrollTop).toBe(50))
  })

  it('restores the entry the reader came from when Back has no Navigation API and pushes the Files URL', async () => {
    stubFetch()
    renderFilesRoute('?path=report.html', { reader: <TaskReportRoute /> })
    fireEvent.click(await waitFor(() => { const dir = treeButton('files-dir', 'src'); expect(dir).not.toBeNull(); return dir! }))
    await waitFor(() => expect(treeButton('files-file', 'src/nested.md')).not.toBeNull())
    scrollTo(pane(), 90)
    fireEvent.click(await screen.findByRole('link', { name: 'Open reader' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Back' }))
    await waitFor(() => expect(treeButton('files-file', 'src/nested.md')).not.toBeNull())
    expect(treeButton('files-dir', 'src')!.dataset.state).toBe('open')
    await waitFor(() => expect(pane().scrollTop).toBe(90))
  })

  it('restores the tree offset only after the remembered folders have loaded again', async () => {
    let release!: () => void
    const listing = new Promise<void>(done => { release = done })
    let fetches = 0
    stubFetch({ 'GET /api/v1/runs/r1/files?path=src': (async () => {
      fetches++
      if (fetches > 1) await listing
      return jsonResponse(FILES.src)
    }) as unknown as () => Response })
    const client = renderFilesRoute('?path=hello.ts')
    fireEvent.click(await waitFor(() => { const dir = treeButton('files-dir', 'src'); expect(dir).not.toBeNull(); return dir! }))
    await waitFor(() => expect(treeButton('files-file', 'src/nested.md')).not.toBeNull())
    scrollTo(pane(), 120)
    fireEvent.click(screen.getByRole('button', { name: 'Go to reader' }))
    await screen.findByText('reader')
    client.removeQueries({ predicate: query => query.queryKey.includes('src') })
    fireEvent.click(screen.getByRole('button', { name: 'History Back' }))
    await waitFor(() => expect(document.querySelector('[data-slot="files-tree-loading"]')).not.toBeNull())
    expect(pane().scrollTop).toBe(0)
    release()
    await waitFor(() => expect(treeButton('files-file', 'src/nested.md')).not.toBeNull())
    await waitFor(() => expect(pane().scrollTop).toBe(120))
  })

  it('shows each entry\'s own tree on Back between two file selections inside Files', async () => {
    stubFetch()
    renderFilesRoute('?path=hello.ts')
    fireEvent.click(await waitFor(() => { const dir = treeButton('files-dir', 'src'); expect(dir).not.toBeNull(); return dir! }))
    await waitFor(() => expect(treeButton('files-file', 'src/nested.md')).not.toBeNull())
    await openFile('logo.png')
    await waitFor(() => expect(document.querySelector('[data-slot="file-preview-image"]')).not.toBeNull())
    fireEvent.click(treeButton('files-dir', 'src')!) // collapse it at the logo.png entry
    await waitFor(() => expect(treeButton('files-dir', 'src')!.dataset.state).toBe('closed'))
    fireEvent.click(screen.getByRole('button', { name: 'History Back' }))
    await waitFor(() => expect(document.querySelector('[data-slot="file-preview-code"]')?.textContent).toContain("export const hi = 'world'"))
    await waitFor(() => expect(treeButton('files-dir', 'src')!.dataset.state).toBe('open'))
  })

  it('finishes the restore when a remembered folder is collapsed while its listing loads', async () => {
    let release!: () => void
    const listing = new Promise<void>(done => { release = done })
    let fetches = 0
    stubFetch({ 'GET /api/v1/runs/r1/files?path=src': (async () => {
      fetches++
      if (fetches > 1) await listing
      return jsonResponse(FILES.src)
    }) as unknown as () => Response })
    const client = renderFilesRoute('?path=hello.ts')
    fireEvent.click(await waitFor(() => { const dir = treeButton('files-dir', 'src'); expect(dir).not.toBeNull(); return dir! }))
    await waitFor(() => expect(treeButton('files-file', 'src/nested.md')).not.toBeNull())
    scrollTo(pane(), 120)
    fireEvent.click(screen.getByRole('button', { name: 'Go to reader' }))
    await screen.findByText('reader')
    client.removeQueries({ predicate: query => query.queryKey.includes('src') })
    fireEvent.click(screen.getByRole('button', { name: 'History Back' }))
    await waitFor(() => expect(document.querySelector('[data-slot="files-tree-loading"]')).not.toBeNull())
    fireEvent.click(treeButton('files-dir', 'src')!)
    await waitFor(() => expect(pane().scrollTop).toBe(120))
    release()
  })

  it('restores the main pane only after the selected file\'s preview has loaded again', async () => {
    let release!: () => void
    const preview = new Promise<void>(done => { release = done })
    let fetches = 0
    stubFetch({ 'GET /api/v1/runs/r1/file-link?path=hello.ts': (async () => {
      fetches++
      if (fetches > 1) await preview
      return jsonResponse({ ...FILES['hello.ts'], source: 'worktree' })
    }) as unknown as () => Response })
    const client = renderFilesRoute('?path=hello.ts')
    await waitFor(() => expect(document.querySelector('[data-slot="file-preview-code"]')).not.toBeNull())
    scrollTo(mainPane(), 300)
    fireEvent.click(screen.getByRole('button', { name: 'Go to reader' }))
    await screen.findByText('reader')
    client.removeQueries({ predicate: query => query.queryKey.includes('file-link') })
    fireEvent.click(screen.getByRole('button', { name: 'History Back' }))
    await screen.findByText('Loading file…')
    expect(mainPane().scrollTop).toBe(0)
    release()
    await waitFor(() => expect(document.querySelector('[data-slot="file-preview-code"]')).not.toBeNull())
    await waitFor(() => expect(mainPane().scrollTop).toBe(300))
  })

  it('remembers the scroll of the pane that scrolls on its own, not the shell main, in a side pane', async () => {
    stubFetch()
    renderFilesRoute('?path=hello.ts', { sidePane: true })
    await waitFor(() => expect(document.querySelector('[data-slot="file-preview-code"]')).not.toBeNull())
    const side = document.querySelector<HTMLElement>('[data-slot="side-pane"]')!
    scrollTo(side, 300)
    await toReaderAndBack()
    await waitFor(() => expect(document.querySelector('[data-slot="file-preview-code"]')).not.toBeNull())
    await waitFor(() => expect(side.scrollTop).toBe(300))
    expect(mainPane().scrollTop).toBe(0)
  })

  it('keeps the tree sticky and sized to the viewport with no pane that scrolls on its own', async () => {
    stubFetch()
    renderFilesRoute('?path=hello.ts')
    await screen.findByRole('heading', { name: 'Worktree files' })
    expect(pane().className).toBe('w-full shrink-0 rounded-xl border border-border bg-card md:sticky md:top-[var(--diff-sticky-top)] md:max-h-[calc(100dvh_-_64px_-_var(--diff-sticky-top)_-_1rem)] md:overflow-y-auto md:overscroll-contain md:p-3.5 md:w-(--workbench-tree)')
    expect(pane().style.getPropertyValue('--scroll-root-height')).toBe('')
  })

  it('keeps the tree sticky and sized to the visible height of a pane that scrolls on its own', async () => {
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockImplementation(function (this: HTMLElement) {
      return this.hasAttribute('data-scroll-root') ? 800 : 0
    })
    stubFetch()
    renderFilesRoute('?path=hello.ts', { sidePane: true })
    await screen.findByRole('heading', { name: 'Worktree files' })
    expect(pane().className).toContain('md:sticky md:top-[var(--diff-sticky-top)] md:max-h-[calc(var(--scroll-root-height)_-_var(--diff-sticky-top)_-_1rem)] md:overflow-y-auto')
    expect(pane().className).not.toContain('100dvh')
    // 800 px tall less its 16 px top padding.
    expect(pane().style.getPropertyValue('--scroll-root-height')).toBe('784px')
  })

  it('restores the pane scroll when the worktree is gone and the root listing refuses', async () => {
    stubFetch({ 'GET /api/v1/runs/r1/files?path=': () => jsonResponse({ error: 'worktree removed' }, 409) })
    renderFilesRoute('?path=hello.ts')
    await screen.findByRole('heading', { name: 'No files to browse' })
    scrollTo(pane(), 40)
    await toReaderAndBack()
    await screen.findByRole('heading', { name: 'No files to browse' })
    await waitFor(() => expect(pane().scrollTop).toBe(40))
  })

  it('offers no source toggle or reader for an HTML file it cannot read', async () => {
    stubFetch()
    renderFilesRoute('?path=huge.html')
    expect((await screen.findByRole('heading', { name: 'Too large to preview' }))).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'View source' })).toBeNull()
    expect(screen.queryByRole('link', { name: 'Open reader' })).toBeNull()
  })

  it.each([
    ['/tasks/r1', '/tasks/r1/report?path=report.html'],
    ['/p/demo/tasks/r1', '/p/demo/tasks/r1/report?path=report.html'],
    ['/p/tasks/tasks/r1', '/p/tasks/tasks/r1/report?path=report.html'],
    ['/p/tasks/tasks/r1/files', '/p/tasks/tasks/r1/report?path=report.html'],
  ])('links the reader from the task path at %s, whatever the project is named, as the side pane shows Files at the bare task URL (hearsay-tools/squawk#4729)', async (at, reader) => {
    stubFetch()
    render(
      <QueryClientProvider client={createQueryClient()}>
        <MemoryRouter initialEntries={[`${at}?path=report.html`]}>
          <ShellMain>
            <Routes>
              <Route path="/tasks/:id" element={<TaskFilesRoute />} />
              <Route path="/p/:projectId/tasks/:id" element={<TaskFilesRoute />} />
              <Route path="/p/:projectId/tasks/:id/files" element={<TaskFilesRoute />} />
            </Routes>
          </ShellMain>
        </MemoryRouter>
      </QueryClientProvider>,
    )
    expect((await screen.findByRole('link', { name: 'Open reader' })).getAttribute('href')).toBe(reader)
  })

  it('shows an HTML file as a sandboxed preview first, with View source and Open reader', async () => {
    stubFetch()
    renderFilesRoute('?path=report.html')
    await waitFor(() => expect(document.querySelector('[data-slot="html-report-frame"]')?.getAttribute('srcdoc')).toContain('<h1>Quarterly</h1>'))
    expect(screen.getByRole('link', { name: 'Open reader' }).getAttribute('href')).toBe('/tasks/r1/report?path=report.html')
    fireEvent.click(screen.getByRole('button', { name: 'View source' }))
    expect(document.querySelector('[data-slot="file-preview-code"]')?.textContent).toContain('<h1>Quarterly</h1>')
    expect(document.querySelector('[data-slot="html-report-frame"]')).toBeNull()
  })

  it('Back restores the previous file selection', async () => {
    stubFetch()
    renderFilesRoute('?path=hello.ts')
    await screen.findByRole('textbox', { name: 'File path in the worktree' })
    await openFile('logo.png')
    await waitFor(() => expect(document.querySelector('[data-slot="file-preview-image"]')).not.toBeNull())
    fireEvent.click(screen.getByRole('button', { name: 'History Back' }))
    await waitFor(() => expect(document.querySelector('[data-slot="file-preview-code"]')?.textContent).toContain("export const hi = 'world'"))
    expect((screen.getByRole('textbox', { name: 'File path in the worktree' }) as HTMLInputElement).value).toBe('hello.ts')
  })

  it('opens a bookmarked file selection without searching the tree', async () => {
    stubFetch()
    renderFilesRoute('?path=hello.ts')
    await waitFor(() => expect(document.querySelector('[data-slot="file-preview-code"]')?.textContent).toContain("export const hi = 'world'"))
  })

  it('opens a published snapshot even after the worktree is gone', async () => {
    stubFetch({
      'GET /api/v1/runs/r1/files?path=': () => jsonResponse({ error: 'Worktree removed' }, 409),
      'GET /api/v1/runs/r1/artifacts/report': () => jsonResponse({ type: 'file', path: 'decision.txt', source: 'artifact', size: 8, binary: false, tooLarge: false, content: 'snapshot', artifact: SNAPSHOT }),
    })
    renderFilesRoute('?artifact=report')
    await waitFor(() => expect(document.querySelector('[data-slot="file-preview-code"]')?.textContent).toContain('snapshot'))
    expect(screen.getByRole('link', { name: 'Download' })).toBeTruthy()
  })

  it("renders under the task layout's header with Files active, the root listing, and the select-a-file prompt", async () => {
    stubFetch()
    // The task layout renders the header above every tab (hearsay-tools/squawk#4695); the route
    // renders none of its own.
    render(
      <QueryClientProvider client={createQueryClient()}>
        <MemoryRouter initialEntries={['/tasks/r1/files']}>
          <Routes>
            <Route path="/tasks/:id" element={<TaskPreviewLayout />}>
              <Route path="files" element={<TaskFilesRoute />} />
            </Route>
          </Routes>
        </MemoryRouter>
      </QueryClientProvider>,
    )

    await waitFor(() => expect(document.querySelector('[data-slot="files-tree"]')).not.toBeNull())
    await waitFor(() => expect(
      document.querySelector('[data-slot="run-tabs"] a[aria-current="page"]')?.textContent,
    ).toBe('Files'))
    expect(document.querySelectorAll('[data-slot="run-header"]')).toHaveLength(1)
    // Dirs first (the server's order, rendered verbatim), then files.
    const rows = [...document.querySelectorAll('[data-slot="files-dir"], [data-slot="files-file"]')].map(
      (el) => (el as HTMLElement).dataset.path,
    )
    expect(rows).toEqual(['src', 'big.txt', 'blob.dat', 'hello.ts', 'logo.png'])
    // Nothing selected yet — the pane says so instead of pretending.
    expect(screen.getByRole('heading', { level: 2, name: 'Select a file' })).toBeTruthy()
  })

  it('directories are lazy: closed by default, fetched only on first expand', async () => {
    const sent = stubFetch()
    renderFilesRoute()
    await waitFor(() => expect(treeButton('files-dir', 'src')).not.toBeNull())

    // Closed, and its listing was NOT fetched.
    expect(treeButton('files-dir', 'src')?.dataset.state).toBe('closed')
    expect(sent.some((r) => r.includes('path=src'))).toBe(false)

    fireEvent.click(treeButton('files-dir', 'src')!)
    await waitFor(() => expect(treeButton('files-file', 'src/nested.md')).not.toBeNull())
    expect(sent.some((r) => r === 'GET /api/v1/runs/r1/files?path=src')).toBe(true)
    expect(treeButton('files-dir', 'src')?.dataset.state).toBe('open')

    // Collapsing folds the rows again.
    fireEvent.click(treeButton('files-dir', 'src')!)
    expect(treeButton('files-file', 'src/nested.md')).toBeNull()
  })

  it('a text file previews with line numbers and Shiki tokens by extension', async () => {
    stubFetch()
    renderFilesRoute()
    await openFile('hello.ts')

    await waitFor(() => expect(document.querySelector('[data-slot="file-preview-code"]')).not.toBeNull())
    const code = document.querySelector('[data-slot="file-preview-code"]') as HTMLElement
    expect(code.dataset.lang).toBe('typescript')
    expect(code.textContent).toContain("export const hi = 'world'")
    // The header names the file and its honest size.
    expect(document.querySelector('[data-slot="file-preview-head"]')?.textContent).toContain('hello.ts')
    expect(document.querySelector('[data-slot="file-preview-head"]')?.textContent).toContain('27 B')
    // The singleton's tokens land: at least one span carries a --syn-* color.
    await waitFor(
      () => {
        const colored = [...code.querySelectorAll('span[style]')].some((el) =>
          (el.getAttribute('style') ?? '').includes('var(--syn'),
        )
        expect(colored).toBe(true)
      },
      { timeout: 5000 },
    )
  })

  it('the code viewer wraps long lines by default and its header toggle turns wrapping off', async () => {
    stubFetch()
    renderFilesRoute()
    await openFile('hello.ts')

    await waitFor(() => expect(document.querySelector('[data-slot="file-preview-code"]')).not.toBeNull())
    const toggle = document.querySelector<HTMLButtonElement>('[data-slot="file-preview-head"] [data-slot="wrap-toggle"]')!
    const line = () => document.querySelector('[data-slot="file-preview-code"] .flex > span:last-child')!
    expect(toggle.getAttribute('aria-pressed')).toBe('true')
    expect(line().className).toContain('whitespace-pre-wrap')
    fireEvent.click(toggle)
    expect(toggle.getAttribute('aria-pressed')).toBe('false')
    expect(line().className).not.toContain('whitespace-pre-wrap')
  })

  it('an image renders inline through the raw URL (binary flag notwithstanding)', async () => {
    stubFetch()
    renderFilesRoute()
    await openFile('logo.png')

    await waitFor(() => expect(document.querySelector('[data-slot="file-preview-image"]')).not.toBeNull())
    const img = document.querySelector('[data-slot="file-preview-image"]') as HTMLImageElement
    expect(img.getAttribute('src')).toBe('/api/v1/runs/r1/file-link?path=logo.png&raw=1')
    expect(img.getAttribute('alt')).toBe('logo.png')
  })

  it('previews a bounded raster larger than the text preview cap', async () => {
    stubFetch({ 'GET /api/v1/runs/r1/file-link?path=logo.png': () => jsonResponse({ type: 'file', path: 'logo.png', source: 'worktree', size: 1024 * 1024, binary: true, tooLarge: true }) })
    renderFilesRoute('?path=logo.png')
    await waitFor(() => expect(document.querySelector('[data-slot="file-preview-image"]')).not.toBeNull())
  })
  it('keeps the path field synchronized with URL selection changes', async () => {
    stubFetch()
    renderFilesRoute('?path=hello.ts')
    await openFile('logo.png')
    await waitFor(() => expect((screen.getByRole('textbox') as HTMLInputElement).value).toBe('logo.png'))
  })
  it('a size-capped file gets the honest too-large state, never a fake preview', async () => {
    stubFetch()
    renderFilesRoute()
    await openFile('big.txt')

    await waitFor(() =>
      expect(screen.getByRole('heading', { level: 2, name: 'Too large to preview' })).toBeTruthy(),
    )
    expect(document.querySelector('[data-slot="file-preview"]')?.textContent).toContain('878.9 kB')
  })

  it('a binary non-image gets the binary state', async () => {
    stubFetch()
    renderFilesRoute()
    await openFile('blob.dat')

    await waitFor(() =>
      expect(screen.getByRole('heading', { level: 2, name: 'Binary file' })).toBeTruthy(),
    )
  })

  it('a per-file 409 shows the server words as a refusal, not an outage', async () => {
    stubFetch({
      'GET /api/v1/runs/r1/file-link?path=hello.ts': () =>
        jsonResponse({ type: 'unavailable', path: 'hello.ts', reason: 'symlinks are not served: hello.ts' }),
    })
    renderFilesRoute()
    await openFile('hello.ts')

    await waitFor(() =>
      expect(screen.getByRole('heading', { level: 2, name: 'Cannot preview this file' })).toBeTruthy(),
    )
    expect(document.querySelector('[data-slot="file-preview"]')?.textContent).toContain('symlinks are not served')
  })

  it('a root 409 ("no worktree") replaces the whole browser with the server reason', async () => {
    stubFetch({
      'GET /api/v1/runs/r1/files?path=': () =>
        jsonResponse({ error: 'no worktree — this task ran directly in the repo working tree' }, 409),
    })
    renderFilesRoute()

    await waitFor(() =>
      expect(screen.getByRole('heading', { level: 2, name: 'No files to browse' })).toBeTruthy(),
    )
    expect(document.body.textContent).toContain('no worktree')
    expect(document.querySelector('[data-slot="files-tree"]')).toBeNull()
  })

  it('a non-409 root failure is a danger state', async () => {
    stubFetch({
      'GET /api/v1/runs/r1/files?path=': () => jsonResponse({ error: 'boom' }, 500),
    })
    renderFilesRoute()

    await waitFor(() =>
      expect(screen.getByRole('heading', { level: 2, name: 'Could not load the files' })).toBeTruthy(),
    )
    expect(document.querySelector('[data-slot="centered-state"]')?.getAttribute('data-tone')).toBe('danger')
  })
})

it('opens a known worktree path without fetching unopened directories', async () => {
  const sent = stubFetch()
  renderFilesRoute()
  const input = await screen.findByRole('textbox', { name: 'File path in the worktree' })
  fireEvent.change(input, { target: { value: 'src/nested.md' } })
  fireEvent.click(screen.getByRole('button', { name: 'Open file' }))
  await waitFor(() => expect(sent).toContain('GET /api/v1/runs/r1/file-link?path=src%2Fnested.md'))
  expect(sent).not.toContain('GET /api/v1/runs/r1/files?path=src')
})

it('explains a directory entered in the file-path control instead of blanking the preview', async () => {
  stubFetch()
  renderFilesRoute()
  const input = await screen.findByRole('textbox', { name: 'File path in the worktree' })
  fireEvent.change(input, { target: { value: 'src' } })
  fireEvent.click(screen.getByRole('button', { name: 'Open file' }))
  expect(await screen.findByText('Choose a file inside this directory.')).toBeTruthy()
})

it('strips absolute worktree prefixes in the file preview header', async () => {
  stubFetch({
    'GET /api/v1/runs/r1/file-link?path=src%2Fauth%2Ftokens.ts': () =>
      jsonResponse({
        type: 'file',
        path: '/home/dev/repo/.ai/cezar/worktrees/r1/src/auth/tokens.ts',
        source: 'worktree',
        size: 18,
        binary: false,
        tooLarge: false,
        content: 'export const x = 1\n',
      }),
  })
  renderFilesRoute('?path=src/auth/tokens.ts')
  await waitFor(() =>
    expect(document.querySelector('[data-slot="file-preview-head"]')?.textContent).toContain('src/auth/tokens.ts'),
  )
  expect(document.querySelector('[data-slot="file-preview-head"]')?.textContent).not.toContain('.ai/cezar/worktrees')
})

describe('the task\'s selected file on the Files tab', () => {
  function LocationProbe() {
    const location = useLocation()
    return <output data-slot="location" data-navigation={useNavigationType()}>{location.pathname + location.search}</output>
  }

  /** Files reached the way a tab click reaches it: a pushed navigation from another page. */
  function renderFromElsewhere() {
    function GoToFiles() {
      const navigate = useNavigate()
      return <button onClick={() => void navigate('/tasks/r1/files')}>Go to Files</button>
    }
    render(
      <QueryClientProvider client={createQueryClient()}>
        <MemoryRouter initialEntries={['/elsewhere']}>
          <HistoryBack />
          <GoToFiles />
          <LocationProbe />
          <ShellMain>
            <Routes>
              <Route path="/elsewhere" element={<p>elsewhere</p>} />
              <Route path="/tasks/:id/files" element={<TaskFilesRoute />} />
            </Routes>
          </ShellMain>
        </MemoryRouter>
      </QueryClientProvider>,
    )
    fireEvent.click(screen.getByRole('button', { name: 'Go to Files' }))
  }
  const location = () => document.querySelector('[data-slot="location"]')!

  it('opens the selected file when the visit names no file, replacing the bare URL', async () => {
    setSelectedFile('r1', 'hello.ts')
    stubFetch()
    renderFromElsewhere()

    await waitFor(() => expect(document.querySelector('[data-slot="file-preview-code"]')?.textContent).toContain("export const hi = 'world'"))
    expect(location().textContent).toBe('/tasks/r1/files?path=hello.ts')
    expect(location().getAttribute('data-navigation')).toBe('REPLACE')
    fireEvent.click(screen.getByRole('button', { name: 'History Back' }))
    await screen.findByText('elsewhere')
  })

  it('opens the selected file even when it is no longer changed', async () => {
    setSelectedFile('r1', 'src/nested.md')
    stubFetch()
    renderFromElsewhere()

    await waitFor(() => expect(location().textContent).toBe('/tasks/r1/files?path=src%2Fnested.md'))
  })

  it('keeps the file a URL names over the selected file', async () => {
    setSelectedFile('r1', 'logo.png')
    stubFetch()
    renderFilesRoute('?path=hello.ts')

    await waitFor(() => expect(document.querySelector('[data-slot="file-preview-code"]')?.textContent).toContain("export const hi = 'world'"))
    expect(selectedFile('r1')).toBe('hello.ts')
  })

  it('stores an absolute worktree path from a file link as the path the Git tabs compare', async () => {
    stubFetch()
    renderFilesRoute(`?path=${encodeURIComponent('/tmp/wt/r1/hello.ts')}`)

    await waitFor(() => expect(selectedFile('r1')).toBe('hello.ts'))
  })

  it('stays bare on Back or Forward to a bare entry', async () => {
    setSelectedFile('r1', 'hello.ts')
    stubFetch()
    renderFilesRoute()

    await waitFor(() => expect(treeButton('files-file', 'hello.ts')).not.toBeNull())
    expect(document.querySelector('[data-slot="file-preview-code"]')).toBeNull()
  })

  it('makes a picked file the task\'s selected file, but not a published artifact', async () => {
    stubFetch({
      'GET /api/v1/runs/r1/artifacts': () => jsonResponse({ artifacts: [SNAPSHOT] }),
      'GET /api/v1/runs/r1/artifacts/report': () => jsonResponse({ type: 'file', path: 'decision.txt', source: 'artifact', size: 8, binary: false, tooLarge: false, content: 'snapshot', artifact: SNAPSHOT }),
    })
    renderFilesRoute()

    await openFile('hello.ts')
    await waitFor(() => expect(selectedFile('r1')).toBe('hello.ts'))
    fireEvent.click(await screen.findByRole('button', { name: 'decision.txt' }))
    await waitFor(() => expect(document.querySelector('[data-slot="file-preview-code"]')?.textContent).toContain('snapshot'))

    expect(selectedFile('r1')).toBe('hello.ts')
  })
})

describe('the Files tree on a phone (hearsay-tools/squawk#4852)', () => {
  /** The disclosure bar and whether the tree it folds shows below md. */
  function disclosure() {
    const bar = document.querySelector<HTMLButtonElement>('[data-slot="files-tree-toggle"]')!
    const body = document.getElementById(bar.getAttribute('aria-controls')!)!
    return { bar, open: bar.getAttribute('aria-expanded') === 'true' && body.dataset.state === 'open' }
  }
  const detail = () => document.querySelector('[data-slot="files-tree-toggle-detail"]')?.textContent

  it('keeps the tree open while no file is open, and folds it into a bar naming the file a pick opens', async () => {
    stubFetch()
    renderFilesRoute()
    await waitFor(() => expect(treeButton('files-file', 'hello.ts')).not.toBeNull())
    expect(disclosure().open).toBe(true)
    expect(detail()).toBeUndefined()

    await openFile('hello.ts')
    await waitFor(() => expect(document.querySelector('[data-slot="file-preview-code"]')?.textContent).toContain("export const hi = 'world'"))
    expect(disclosure().open).toBe(false)
    expect(disclosure().bar.textContent).toContain('Worktree files')
    expect(detail()).toBe('hello.ts')

    fireEvent.click(disclosure().bar)
    expect(disclosure().open).toBe(true)
    await openFile('logo.png')
    expect(disclosure().open).toBe(false)
    await waitFor(() => expect(detail()).toBe('logo.png'))
  })

  it('starts closed on a link that names a file', async () => {
    stubFetch()
    renderFilesRoute('?path=hello.ts')
    await waitFor(() => expect(document.querySelector('[data-slot="file-preview-code"]')).not.toBeNull())
    expect(disclosure().open).toBe(false)
    expect(detail()).toBe('hello.ts')
  })

  it('names an open published artifact by its name', async () => {
    stubFetch({
      'GET /api/v1/runs/r1/artifacts': () => jsonResponse({ artifacts: [SNAPSHOT] }),
      'GET /api/v1/runs/r1/artifacts/report': () => jsonResponse({ type: 'file', path: 'decision.txt', source: 'artifact', size: 8, binary: false, tooLarge: false, content: 'snapshot', artifact: SNAPSHOT }),
    })
    renderFilesRoute('?artifact=report')
    await waitFor(() => expect(detail()).toBe('decision.txt'))
    expect(disclosure().open).toBe(false)
  })
})
