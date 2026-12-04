import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter, useLocation } from 'react-router'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { TaskFileContext } from './file-links'
import { AssistantMessage, UserBubble } from './thread-items'
import { ReportCards, reportReferences } from './report-cards'

const { metadata } = vi.hoisted(() => ({ metadata: vi.fn() }))
vi.mock('@/api/queries', () => ({ useArtifactMetadata: metadata }))
const artifactId = '11111111-1111-4111-8111-111111111111'
const context = { runId: 'run-1', projectId: 'project-1' }
const href = `/p/project-1/tasks/run-1/files?artifact=${artifactId}`
const text = `The answer remains. [findings.html](${href})`
function Location() {
  const location = useLocation()
  return <output data-navigation-state={JSON.stringify(location.state)}>{location.pathname}{location.search}</output>
}
function setup() {
  return render(<MemoryRouter initialEntries={['/p/project-1/tasks/run-1']}><TaskFileContext.Provider value={context}>
    <p>The answer remains.</p><ReportCards text={text} messageKey="message-1" /><Location />
  </TaskFileContext.Provider></MemoryRouter>)
}
afterEach(() => { cleanup(); vi.clearAllMocks(); vi.unstubAllGlobals() })

describe('report reference discovery', () => {
  it('de-duplicates a publication in source order and preserves distinct reports', () => {
    const other = '22222222-2222-4222-8222-222222222222'
    expect(reportReferences(`${text} [again](${href}) [second](${href.replace(artifactId, other)})`, context).map(item => item.artifactId)).toEqual([artifactId, other])
  })
  it('ignores remote URLs, local HTML paths, code, images and other projects', () => {
    expect(reportReferences(`\`[code](${href})\` ![image](${href}) [remote](https://example.com/report.html) [local](/tmp/report.html) [foreign](${href.replace('project-1', 'project-2')})`, context)).toEqual([])
  })
  it('reads the escaped file labels emitted by artifact publish', () => {
    const escaped = `[report\\-results\\[2\\]\\.html](${href})`
    expect(reportReferences(escaped, context)[0]?.label).toBe('report-results[2].html')
    expect(reportReferences(`!${escaped}`, context)).toEqual([])
  })
  it('keeps same-project worker publications with their source task', () => {
    expect(reportReferences(text.replace('tasks/run-1', 'tasks/worker-1'), context)[0]?.runId).toBe('worker-1')
  })
  it('does not offer an unfinished streaming link', () => {
    expect(reportReferences(`[findings](${href}`, context)).toEqual([])
  })
})

describe('report cards', () => {
  it('places one card after assistant text and leaves user messages as plain links', () => {
    metadata.mockReturnValue({ isPending: false, data: { artifact: { name: 'findings.html', title: 'Findings' } } })
    const { container } = render(<MemoryRouter initialEntries={['/p/project-1/tasks/run-1']}><TaskFileContext.Provider value={context}>
      <AssistantMessage text={`${text} [again](${href})`} messageKey="message-1" />
      <UserBubble text={text} />
    </TaskFileContext.Provider></MemoryRouter>)
    expect(container.querySelectorAll('[data-slot="report-card"]')).toHaveLength(1)
    const card = container.querySelector('[data-slot="report-cards"]')!
    expect(card.previousElementSibling?.textContent).toContain('The answer remains.')
    expect(card.closest('[data-slot="assistant-message"]')).toBeTruthy()
    expect(container.querySelector('[data-slot="user-bubble"] [data-slot="report-card"]')).toBeNull()
  })

  it('goes to the report tab (hearsay-tools/squawk#4744)', () => {
    metadata.mockReturnValue({ isPending: false, data: { artifact: { name: 'findings.html', title: 'Findings' } } })
    render(<MemoryRouter initialEntries={['/p/project-1/tasks/run-1']}><TaskFileContext.Provider value={context}>
      <ReportCards text={text} messageKey="message-1" /><Location />
    </TaskFileContext.Provider></MemoryRouter>)
    fireEvent.click(screen.getByRole('link', { name: 'Read report' }))
    expect(screen.getByRole('status').textContent).toBe(`/p/project-1/tasks/run-1/report/${artifactId}`)
    // State restore row 'the task has no report with that id': the notice names the card's title.
    expect(JSON.parse(screen.getByRole('status').getAttribute('data-navigation-state')!)).toEqual({ reportTitle: 'Findings' })
  })

  it('goes to the report tab from the fallback link too, when the metadata read failed', () => {
    metadata.mockReturnValue({ isError: true, error: { status: 500 } })
    render(<MemoryRouter initialEntries={['/p/project-1/tasks/run-1']}><TaskFileContext.Provider value={context}>
      <ReportCards text={text} messageKey="message-1" /><Location />
    </TaskFileContext.Provider></MemoryRouter>)
    fireEvent.click(screen.getByRole('link', { name: 'findings.html' }))
    expect(screen.getByRole('status').textContent).toBe(`/p/project-1/tasks/run-1/report/${artifactId}`)
    // A deleted report's card is this fallback: its link carries the label it shows, for the notice.
    expect(JSON.parse(screen.getByRole('status').getAttribute('data-navigation-state')!)).toEqual({ reportTitle: 'findings.html' })
  })

  it('copies the message as plain HTML links without card controls', async () => {
    metadata.mockReturnValue({ isPending: false, data: { artifact: { name: 'findings.html', title: 'Findings' } } })
    const write = vi.fn(async (_items: unknown[]) => {})
    vi.stubGlobal('ClipboardItem', class ClipboardItem {
      constructor(public items: Record<string, Blob>) {}
    })
    vi.stubGlobal('navigator', { ...navigator, clipboard: { write } })
    render(<MemoryRouter initialEntries={['/p/project-1/tasks/run-1']}><TaskFileContext.Provider value={context}>
      <AssistantMessage text={text} messageKey="message-1" />
    </TaskFileContext.Provider></MemoryRouter>)
    fireEvent.click(screen.getByRole('button', { name: 'Copy reply' }))
    await waitFor(() => expect(write).toHaveBeenCalled())
    const item = write.mock.calls[0]![0][0] as { items: Record<string, Blob> }
    const html = await item.items['text/html']!.text()
    expect(html).toContain('<a')
    expect(html).toContain('findings.html')
    expect(html).not.toContain('Read report')
    expect(html).not.toContain('report-card')
  })
  it('loads metadata only and keeps Read working while loading: Read goes to the report tab with the link fragment', () => {
    metadata.mockReturnValue({ isPending: true })
    const { container } = render(<MemoryRouter initialEntries={['/p/project-1/tasks/run-1']}><TaskFileContext.Provider value={context}>
      <ReportCards text={`[findings.html](${href}#totals)`} messageKey="message-1" /><Location />
    </TaskFileContext.Provider></MemoryRouter>)
    expect(screen.getByRole('heading', { name: 'findings.html' })).toBeTruthy()
    expect(metadata).toHaveBeenCalledWith('run-1', artifactId)
    expect(container.querySelector('iframe')).toBeNull()
    const read = screen.getByRole('link', { name: 'Read report' })
    expect(read.getAttribute('href')).toBe(`/p/project-1/tasks/run-1/report/${artifactId}#totals`)
    fireEvent.click(read)
    expect(screen.getByRole('status').textContent).toBe(`/p/project-1/tasks/run-1/report/${artifactId}`)
    // The link carries only the title the card shows, for the notice on a deleted report
    // (hearsay-tools/squawk#4800); no return entry or scroll position, which went with hearsay-tools/squawk#4793.
    expect(JSON.parse(screen.getByRole('status').getAttribute('data-navigation-state')!)).toEqual({ reportTitle: 'findings.html' })
  })
  it('a worker’s report goes to the worker’s report tab, and says that it leaves this task', () => {
    metadata.mockReturnValue({ isPending: false, data: { artifact: { name: 'findings.html', title: 'Findings' } } })
    render(<MemoryRouter initialEntries={['/p/project-1/tasks/run-1']}><TaskFileContext.Provider value={context}>
      <ReportCards text={text.replace('tasks/run-1', 'tasks/worker-1')} messageKey="message-1" /><Location />
    </TaskFileContext.Provider></MemoryRouter>)
    const read = screen.getByRole('link', { name: 'Read report in its task' })
    expect(read.getAttribute('href')).toBe(`/p/project-1/tasks/worker-1/report/${artifactId}`)
    expect(read.querySelector('svg')).toBeTruthy()
    // A report of this task names no other task.
    cleanup()
    setup()
    expect(screen.getByRole('link', { name: 'Read report' }).querySelector('svg')).toBeNull()
  })
  it('uses the metadata title and HTML label after loading', () => {
    metadata.mockReturnValue({ isPending: false, data: { artifact: { id: artifactId, name: 'findings.html', title: 'Release findings' } } })
    setup()
    expect(screen.getByRole('heading', { name: 'Release findings' })).toBeTruthy()
    expect(screen.getByText('HTML report')).toBeTruthy()
    expect(screen.getByRole('link', { name: 'Read report' })).toBeTruthy()
  })
  it.each([404, 500])('keeps the answer and a link to the report tab after metadata error %s', status => {
    metadata.mockReturnValue({ isError: true, error: { status } })
    setup()
    expect(screen.getByText('The answer remains.')).toBeTruthy()
    expect(screen.getByRole('link', { name: 'findings.html' }).getAttribute('href')).toBe(`/p/project-1/tasks/run-1/report/${artifactId}`)
    expect(screen.queryByText('HTML report')).toBeNull()
  })
  it('does not show a card for a non-HTML publication', () => {
    metadata.mockReturnValue({ isPending: false, data: { artifact: { name: 'notes.md' } } })
    setup()
    expect(screen.queryByText('HTML report')).toBeNull()
  })
})
