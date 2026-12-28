import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { MemoryRouter, Route, Routes, useLocation } from 'react-router'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { SplitWorkbenchContext, type SplitWorkbench } from './preview/preview-state'
import { TaskLink } from './task-link'

function Where() { const location = useLocation(); return <output data-state={JSON.stringify(location.state)}>{location.pathname + location.search}</output> }

function renderAt(internal: boolean) {
  render(<MemoryRouter initialEntries={['/p/a/tasks/t']}>
    <TaskLink href="/p/a/tasks/t/report?path=x.html" internal={internal}>Report</TaskLink>
    <Routes><Route path="*" element={<Where />} /></Routes>
  </MemoryRouter>)
}

describe('TaskLink', () => {
  afterEach(cleanup)

  it('navigates inside the app for a resolved link, so Back keeps the source view mounted', () => {
    renderAt(true)
    expect(fireEvent.click(screen.getByRole('link', { name: 'Report' }))).toBe(false)
    expect(document.querySelector('output')!.textContent).toBe('/p/a/tasks/t/report?path=x.html')
    expect(JSON.parse(document.querySelector('output')!.dataset.state!)).toEqual({ readerFrom: '/p/a/tasks/t', filesRestoreKey: expect.any(String) })
  })

  it('names the entry of the page, not the one that opened the New task panel over it', () => {
    render(<MemoryRouter initialEntries={[{ pathname: '/p/a/tasks/t', key: 'panel', state: { newTaskPanel: { project: 'a', opened: true, page: 'thread' } } }]}>
      <TaskLink href="/p/a/tasks/t/files" internal>Files</TaskLink>
      <Where />
    </MemoryRouter>)
    fireEvent.click(screen.getByRole('link', { name: 'Files' }))
    expect(JSON.parse(document.querySelector('output')!.dataset.state!)).toMatchObject({ filesRestoreKey: 'thread' })
  })

  it('leaves modified clicks to the browser (new tab, new window)', () => {
    renderAt(true)
    expect(fireEvent.click(screen.getByRole('link', { name: 'Report' }), { ctrlKey: true })).toBe(true)
    expect(document.querySelector('output')!.textContent).toBe('/p/a/tasks/t')
  })

  it('keeps the confirmation for a link it did not resolve', () => {
    renderAt(false)
    fireEvent.click(screen.getByRole('link', { name: 'Report' }))
    expect(document.querySelector('output')!.textContent).toBe('/p/a/tasks/t')
    expect(document.querySelector('[data-slot="link-safety-dialog"]')).not.toBeNull()
  })

  it('renders a plain link outside a router', () => {
    render(<TaskLink href="/p/a/tasks/t/report?path=x.html" internal>Report</TaskLink>)
    expect(screen.getByRole('link', { name: 'Report' }).getAttribute('href')).toBe('/p/a/tasks/t/report?path=x.html')
  })
})

describe('TaskLink in the split workbench (hearsay-tools/squawk#4375)', () => {
  afterEach(cleanup)

  function renderLink(href: string, workbench: Partial<SplitWorkbench>) {
    const revealChange = vi.fn((path: string) => path === 'src/a.ts')
    const value: SplitWorkbench = { available: true, showing: true, setOn: () => undefined, revealChange, ...workbench }
    render(<MemoryRouter initialEntries={['/tasks/t']}>
      <SplitWorkbenchContext.Provider value={value}>
        <TaskLink href={href} internal>File</TaskLink>
      </SplitWorkbenchContext.Provider>
      <Routes><Route path="*" element={<Where />} /></Routes>
    </MemoryRouter>)
    return revealChange
  }
  const where = () => document.querySelector('output')!.textContent

  it('reveals a changed file in the Changes pane instead of opening Files', () => {
    const revealChange = renderLink('/tasks/t/files?path=src%2Fa.ts', {})
    expect(fireEvent.click(screen.getByRole('link', { name: 'File' }))).toBe(false)
    expect(revealChange).toHaveBeenCalledWith('src/a.ts')
    expect(where()).toBe('/tasks/t')
  })

  it('opens Files as before for a file that did not change', () => {
    renderLink('/tasks/t/files?path=README.md', {})
    fireEvent.click(screen.getByRole('link', { name: 'File' }))
    expect(where()).toBe('/tasks/t/files?path=README.md')
  })

  it('opens Files as before while the pane is closed, and leaves reports and modified clicks alone', () => {
    const revealChange = renderLink('/tasks/t/files?path=src%2Fa.ts', { showing: false })
    fireEvent.click(screen.getByRole('link', { name: 'File' }))
    expect(where()).toBe('/tasks/t/files?path=src%2Fa.ts')
    cleanup()
    const reports = renderLink('/tasks/t/report?path=src%2Fa.ts', {})
    fireEvent.click(screen.getByRole('link', { name: 'File' }))
    expect(where()).toBe('/tasks/t/report?path=src%2Fa.ts')
    cleanup()
    const modified = renderLink('/tasks/t/files?path=src%2Fa.ts', {})
    expect(fireEvent.click(screen.getByRole('link', { name: 'File' }), { metaKey: true })).toBe(true)
    expect([revealChange, reports, modified].every((spy) => spy.mock.calls.length === 0)).toBe(true)
  })
})

