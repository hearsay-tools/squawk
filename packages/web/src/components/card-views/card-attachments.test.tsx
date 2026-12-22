// real-clock: fixed ISO fixture timestamps only; no clock-dependent assertions.
import { QueryClientProvider } from '@tanstack/react-query'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ApiRun, CardUiDescriptor, SupervisorCard } from '@open-mercato/cezar-api-client'
import type { CardAttachment } from '@open-mercato/cezar-api-client/contract/card-attachments'
import { RUN_STATUS } from '@open-mercato/cezar-api-client/contract/test-factories.testkit'
import { createQueryClient } from '@/api/query-client'
import { SupervisorCardStack } from '@/components/supervisor-card-stack'
import { resetCardDockMemoryForTests } from '@/lib/card-dock-state'
import { firstActionControl } from '@/routes/task-thread/action-view'
import { installApiRoutes, jsonResponse, type InstalledApiRoutes } from '@/test/fetch-routes'
import { seedRunners } from '@/test/runners.testkit'
import { registeredCardViewIds } from './registry'

const RUN = '00000000-0000-4000-8000-0000000000a1'
const WORKER = '00000000-0000-4000-8000-0000000000a2'
const SHOT = '00000000-0000-4000-8000-0000000000b1'
const REPORT = '00000000-0000-4000-8000-0000000000b2'
const CARD = '00000000-0000-4000-8000-0000000000c1'
const CARD_OPEN: SupervisorCard['phase'] = 'open'
const CARD_SUBMITTED: SupervisorCard['phase'] = 'submitted'

const image: CardAttachment = { type: 'image', artifact: { runId: RUN, artifactId: SHOT }, alt: 'Before the change' }
const link: CardAttachment = { type: 'artifact', artifact: { runId: WORKER, artifactId: REPORT }, label: 'Full report' }
const every: CardAttachment[] = [
  image,
  { type: 'table', columns: ['Option', 'Cost'], rows: [['<b>A</b>', '1'], ['B', '2']] },
  { type: 'checklist', items: [{ text: 'Tests pass', checked: true }, { text: 'Docs', checked: false }] },
  { type: 'markdown', text: 'A **bold** note' },
  link,
]

const questions = [{ header: 'Target', question: 'Which one?', options: [{ label: 'Staging' }, { label: 'Prod' }] }]
const card = (over: Partial<SupervisorCard> = {}): SupervisorCard => ({
  id: CARD, kind: 'manual', authority: 'supervisor', blocking: false, notify: 'while-open', phase: CARD_OPEN, title: 'Check the page', payload: {},
  createdAt: '2026-12-22T10:00:00.000Z', updatedAt: '2026-12-22T10:00:00.000Z', createdByRunId: RUN, ...over,
})
const question = (over: Partial<SupervisorCard> = {}) => card({ kind: 'question', blocking: true, payload: { questions, askSeq: 5, askRequestId: 'ask-1' }, ...over })
const manualUi: CardUiDescriptor = { view: { id: 'checklist' }, submitLabel: 'Done', fields: [] }
const questionUi: CardUiDescriptor = {
  view: { id: 'question' }, submitLabel: 'Answer',
  fields: [{ id: 'q_0', type: 'single_select', label: 'Which one?', header: 'Target', options: [{ value: 'Staging', label: 'Staging' }, { value: 'Prod', label: 'Prod' }], allowFreeText: true, required: true }],
}

let api: InstalledApiRoutes
/** What the artifact metadata route answers: found, deleted, or a server that fails. */
let artifactStatus = 200

function draw(subject: SupervisorCard, ui: CardUiDescriptor, surface: 'thread' | 'drawer' = 'thread') {
  const run: ApiRun = {
    id: RUN, title: 'Task', task: 'Task', workflow: 'quick-task', runner: 'claude', status: RUN_STATUS.waiting,
    createdAt: '2026-12-22T10:00:00.000Z', tokensUsed: 0, archived: false, steps: [], cards: [subject], cardUis: { [subject.id]: ui },
  }
  return render(
    <QueryClientProvider client={seedRunners(createQueryClient())}>
      <MemoryRouter><SupervisorCardStack run={run} projectId="acme" surface={surface} /></MemoryRouter>
    </QueryClientProvider>,
  )
}
const items = (container: HTMLElement) => [...container.querySelectorAll('[data-slot="card-attachment"]')].map((node) => node.getAttribute('data-type'))
const submits = () => api.requests.filter((request) => request.url.includes('/submit'))

beforeEach(() => {
  artifactStatus = 200
  api = installApiRoutes([
    { method: 'POST', path: /\/submit$/, respond: () => jsonResponse({ submitted: true, card: card({ phase: CARD_SUBMITTED }), resumed: true }) },
    {
      path: /runs\/([^/]+)\/artifacts\/([^/?]+)/,
      respond: (_request, match) => artifactStatus === 200
        ? jsonResponse({ id: match![2], runId: match![1], name: 'shot.png', sourcePath: '/tmp/shot.png', createdAt: '2026-12-22T09:00:00.000Z', size: 10, sha256: 'a'.repeat(64) })
        : jsonResponse({ error: 'no' }, artifactStatus),
    },
  ])
  Element.prototype.scrollIntoView = vi.fn()
})
afterEach(() => {
  cleanup()
  resetCardDockMemoryForTests()
  vi.restoreAllMocks()
  api.restore()
})

describe('card attachments', () => {
  it.each([
    ['a manual card', card({ attachments: every }), manualUi, 'thread'],
    ['a manual card in the drawer', card({ attachments: every }), manualUi, 'drawer'],
    ['a question card', question({ attachments: every }), questionUi, 'thread'],
    ['a question card in the drawer', question({ attachments: every }), questionUi, 'drawer'],
  ] as const)('draws the five types on %s', async (_name, subject, ui, surface) => {
    const { container } = draw(subject, ui, surface)
    expect(items(container)).toEqual(['image', 'table', 'checklist', 'markdown', 'artifact'])
    const shot = await screen.findByRole('img', { name: 'Before the change' })
    expect(shot.getAttribute('src')).toBe(`/api/v1/p/acme/runs/${RUN}/artifacts/${SHOT}/image`)
    const table = screen.getByRole('table')
    expect(within(table).getAllByRole('columnheader').map((cell) => cell.textContent)).toEqual(['Option', 'Cost'])
    expect(within(table).getAllByRole('cell').map((cell) => cell.textContent)).toEqual(['<b>A</b>', '1', 'B', '2'])
    expect([...container.querySelectorAll('[data-type="checklist"] li')].map((item) => item.textContent)).toEqual(['Done: Tests pass', 'Not done: Docs'])
    expect(container.querySelector('[data-type="markdown"]')?.textContent).toContain('A bold note')
    // A worker's artifact opens in that worker's task, in the card's project.
    const report = await screen.findByRole('link', { name: 'Full report' })
    expect(report.getAttribute('href')).toBe(`/p/acme/tasks/${WORKER}/report?artifact=${REPORT}`)
  })

  it.each(registeredCardViewIds())('draws them under the %s view', (id) => {
    const isQuestion = id === 'question'
    const { container } = draw(
      isQuestion ? question({ attachments: every }) : card({ kind: 'start_task', attachments: every, payload: { task: 'Do it' } }),
      isQuestion ? questionUi : { ...manualUi, view: { id } },
    )
    expect(container.querySelectorAll('[data-slot="card-attachments"]')).toHaveLength(1)
  })

  it('shows a deleted artifact as no longer available, and the card still submits', async () => {
    artifactStatus = 404
    const { container } = draw(card({ attachments: every }), manualUi)
    await waitFor(() => expect(screen.getAllByText('Attachment no longer available')).toHaveLength(2))
    expect(screen.queryByRole('img', { name: 'Before the change' })).toBeNull()
    expect(screen.queryByRole('link', { name: 'Full report' })).toBeNull()
    expect(screen.getByRole('table')).toBeTruthy()
    fireEvent.click(container.querySelector('[data-action="card-submit"]')!)
    await waitFor(() => expect(submits()).toHaveLength(1))
  })

  it('answers a question card whose artifact is gone', async () => {
    artifactStatus = 404
    draw(question({ attachments: [image] }), questionUi)
    await screen.findByText('Attachment no longer available')
    fireEvent.click(screen.getByRole('button', { name: /Prod/ }))
    await waitFor(() => expect(submits()).toHaveLength(1))
  })

  it('does not call an artifact deleted when the read fails, and reads it again on Retry', async () => {
    artifactStatus = 503
    draw(card({ attachments: [link] }), manualUi)
    await screen.findByText('Could not load this attachment')
    expect(screen.queryByText('Attachment no longer available')).toBeNull()
    artifactStatus = 200
    fireEvent.click(screen.getByRole('button', { name: 'Retry: Full report' }))
    expect(await screen.findByRole('link', { name: 'Full report' })).toBeTruthy()
  })

  it('shows an image deleted after its metadata was read as no longer available', async () => {
    draw(card({ attachments: [image] }), manualUi)
    const shot = await screen.findByRole('img', { name: 'Before the change' })
    artifactStatus = 404
    fireEvent.error(shot)
    expect(await screen.findByText('Attachment no longer available')).toBeTruthy()
  })

  it('shows HTML in Markdown as text and loads no image from it', () => {
    const text = '<b>raw</b> <img src="https://evil.example/a.png"> ![chart](https://evil.example/b.png)\n\n<script>window.bad = true</script>\n\n<iframe src="https://evil.example"></iframe>'
    const { container } = draw(card({ attachments: [{ type: 'markdown', text }] }), manualUi)
    const note = container.querySelector('[data-type="markdown"]')!
    expect(note.querySelectorAll('img, b, script, iframe')).toHaveLength(0)
    expect(note.textContent).toContain('<b>raw</b>')
    expect(note.textContent).toContain('<script>window.bad = true</script>')
    expect(document.querySelectorAll('[src*="evil.example"]')).toHaveLength(0)
  })

  it('adds nothing to a card without attachments', () => {
    for (const attachments of [undefined, []]) {
      const { container, unmount } = draw(card(attachments ? { attachments } : {}), manualUi)
      expect(container.querySelector('[data-slot="supervisor-card"]')).toBeTruthy()
      expect(container.querySelector('[data-slot="card-attachments"]')).toBeNull()
      unmount()
    }
  })

  it('never gives the first focus of the action view to an attachment control', async () => {
    artifactStatus = 503
    const { container } = draw(card({ attachments: [link] }), manualUi)
    const retry = await screen.findByRole('button', { name: 'Retry: Full report' })
    const target = firstActionControl(container.querySelector('[data-slot="supervisor-card"]')!)
    expect(target).not.toBeNull()
    expect(target).not.toBe(retry)
  })
})
