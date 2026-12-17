// real-clock: assignment and message times compare only to each other, not the current day.
import type { SupervisorCard } from '@open-mercato/cezar-api-client'
import { makeRunRecord, RUN_STATUS } from '@open-mercato/cezar-api-client/contract/test-factories.testkit'
import { toRunSummary } from '@open-mercato/cezar-api-client/contract/runs'
import { QueryClientProvider } from '@tanstack/react-query'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import type { ReactNode } from 'react'
import { MemoryRouter } from 'react-router'
import { afterEach, expect, it, vi } from 'vitest'

import * as api from '@/api/client'
import { createQueryClient } from '@/api/query-client'
import { SupervisorCardStack } from '@/components/supervisor-card-stack'
import { AskContext } from './ask-card'
import { ConversationCardBody } from './conversation-card-body'
import { TaskFileContext } from './file-links'
import { Markdown } from './markdown'
import { NoteLine } from './note-line'
import { AssistantMessage, ReasoningItem } from './thread-items'

const sentAt = '2026-12-01T10:00:00Z'
function wrap(children: ReactNode) {
  return render(<MemoryRouter><QueryClientProvider client={createQueryClient()}>
    <TaskFileContext value={{ runId: 'original', projectId: 'owner' }}>
      {children}
    </TaskFileContext>
  </QueryClientProvider></MemoryRouter>)
}
function message(text: string) {
  return wrap(<Markdown breaks sentAt={sentAt}>{text}</Markdown>)
}

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

it('looks up only explicit mentions, not links, commands, fenced code, paths, email, or numeric fragments', async () => {
  const lookup = vi.spyOn(api, 'lookupSquawkCodes').mockResolvedValue([])
  const { container } = message('0814 @123 @@1111 a@10000 @1234.md @0814/dir @0814.0 @1234.1x `hsq task status @0814` `@0814 --force` [`@2345`](https://example.com/@2345) [@2345](https://example.com/@2345) https://example.com/@1234\n\n```\n@1234\n```')
  expect(container.textContent).toContain('@0814')
  await Promise.resolve() // The lookup batches all mounted codes in one microtask.
  expect(lookup).not.toHaveBeenCalled()
})

it('batches by project, links only assignments in force, and previews known deletions', async () => {
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
  const task = toRunSummary(makeRunRecord({ id: 'target', title: 'The other task', archived: true }))
  const lookup = vi.spyOn(api, 'lookupSquawkCodes').mockResolvedValue([
    { ...task, squawkCode: '0814.1.2', squawkCodeAssignedAt: sentAt },
    { ...task, squawkCode: '10000', squawkCodeAssignedAt: '2026-12-02T10:00:00Z' },
    { deleted: true, squawkCode: '0001', squawkCodeAssignedAt: sentAt },
  ])
  const text = 'See (@0814.1.2), @10000 and @9999; @0001. Again @0814.1.2.'
  const { container } = message(text)
  const links = await screen.findAllByRole('link', { name: '@0814.1.2' })
  expect(links).toHaveLength(2)
  expect(links[0]?.getAttribute('href')).toBe('/p/owner/tasks/target')
  expect(lookup).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ projectId: 'owner' }), ['0814.1.2', '10000', '9999', '0001'])
  expect(container.textContent).toBe(text)
  expect(screen.getAllByRole('link')).toHaveLength(2)
  fireEvent.focus(links[0]!)
  expect((await screen.findByRole('tooltip')).textContent).toContain('The other task')
  fireEvent.blur(links[0]!)
  fireEvent.focus(screen.getByText('@0001').parentElement!)
  expect((await screen.findByRole('tooltip')).textContent).toContain('Task deleted')
})

it('links standalone inline-code mentions and dash/ellipsis boundaries while keeping unresolved inline code', async () => {
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
  const task = toRunSummary(makeRunRecord({ id: 'target', title: 'Worker task' }))
  vi.spyOn(api, 'lookupSquawkCodes').mockResolvedValue([
    { ...task, squawkCode: '0814', squawkCodeAssignedAt: sentAt },
    { ...task, squawkCode: '0814.1', squawkCodeAssignedAt: sentAt },
    { ...task, squawkCode: '10000', squawkCodeAssignedAt: '2026-12-02T10:00:00Z' },
  ])
  message('Checked `@0814`, **`@0814.1`**, @0814—done, —@0814–ok, @0814…, `@9999` and `@10000`.')
  expect(await screen.findAllByRole('link', { name: '@0814' })).toHaveLength(4)
  expect(await screen.findAllByRole('link', { name: '@0814.1' })).toHaveLength(1)
  expect(screen.getByText('@9999').tagName).toBe('CODE')
  expect(screen.getByText('@9999').getAttribute('data-streamdown')).toBe('inline-code')
  expect(screen.getByText('@10000').tagName).toBe('CODE')
})

it('links Squawk code mentions across agent transcript surfaces', async () => {
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
  const target = toRunSummary(makeRunRecord({ id: 'target', title: 'Target task' }))
  vi.spyOn(api, 'lookupSquawkCodes').mockResolvedValue([
    { ...target, squawkCode: '0814', squawkCodeAssignedAt: sentAt },
  ])
  const CARD_OPEN: SupervisorCard['phase'] = 'open'
  const hostRun = makeRunRecord({
    id: 'original',
    status: RUN_STATUS.waiting,
    cards: [{
      id: 'card-1',
      kind: 'manual',
      authority: 'supervisor',
      notify: 'while-open',
      title: 'Check worker',
      context: 'Inspect `@0814` before merging.',
      payload: {},
      blocking: false,
      phase: CARD_OPEN,
      createdAt: sentAt,
      updatedAt: sentAt,
      createdByRunId: 'original',
    }],
  })
  wrap(
    <>
      <AssistantMessage text="Reply mentions `@0814`." ts={sentAt} />
      <AskContext text="Question context mentions @0814." ts={sentAt} />
      <ConversationCardBody
        runId="original"
        heading="Message"
        explanations={[]}
        batch={{
          id: 'b1',
          kind: 'progress',
          text: 'Conversation mentions @0814.',
          senderRunId: 'original',
          messages: [{
            kind: 'conversation',
            id: 'c1',
            messageId: 'm1',
            text: 'Conversation mentions @0814.',
            senderRunId: 'original',
            recipientRunId: 'target',
            messageKind: 'progress',
            delivery: 'delivered',
            createdAt: sentAt,
          }],
        }}
      />
      <ReasoningItem text="Thinking about `@0814`." ts={sentAt} />
      <NoteLine note={{ kind: 'note', id: 'summary', tone: 'dim', text: 'Done with @0814.', summary: true, ts: sentAt }} />
      <SupervisorCardStack run={hostRun} projectId="owner" />
    </>,
  )
  fireEvent.click(screen.getByRole('button', { name: /Thinking/ }))
  fireEvent.click(screen.getByRole('button', { name: /Done summary/ }))
  const links = await screen.findAllByRole('link', { name: '@0814' })
  expect(links).toHaveLength(6)
  for (const link of links) expect(link.getAttribute('href')).toBe('/p/owner/tasks/target')
})

it('uses the earliest send time for batched conversation messages and card.createdAt for supervisor cards', async () => {
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
  const CARD_OPEN: SupervisorCard['phase'] = 'open'
  const earlier = '2026-12-01T10:00:00Z'
  const assignedBetween = '2026-12-01T10:05:00Z'
  const later = '2026-12-01T10:10:00Z'
  const existing = toRunSummary(makeRunRecord({ id: 'existing', title: 'Existing task' }))
  const target = toRunSummary(makeRunRecord({ id: 'target', title: 'Later task' }))
  vi.spyOn(api, 'lookupSquawkCodes').mockResolvedValue([
    { ...existing, squawkCode: '0002', squawkCodeAssignedAt: earlier },
    { ...target, squawkCode: '0814', squawkCodeAssignedAt: assignedBetween },
  ])
  const firstMsg = {
    kind: 'conversation' as const, id: 'c1', messageId: 'm1', text: 'Check @0002 and @0814.',
    senderRunId: 'original', recipientRunId: 'r1', messageKind: 'request' as const, delivery: 'delivered' as const, createdAt: earlier,
  }
  const secondMsg = {
    kind: 'conversation' as const, id: 'c2', messageId: 'm2', text: 'Check @0002 and @0814.',
    senderRunId: 'original', recipientRunId: 'r2', messageKind: 'request' as const, delivery: 'delivered' as const, createdAt: later,
  }
  const hostRun = makeRunRecord({
    id: 'original',
    status: RUN_STATUS.waiting,
    cards: [{
      id: 'card-1', kind: 'manual', authority: 'supervisor', notify: 'while-open',
      title: 'Check worker', context: 'Inspect `@0002` and `@0814`.', payload: {}, blocking: false,
      phase: CARD_OPEN, createdAt: earlier, updatedAt: later, createdByRunId: 'original',
    }],
  })

  const batched = wrap(
    <>
      <ConversationCardBody
        runId="original" heading="Request" explanations={[]}
        batch={{ id: 'b-batch', kind: firstMsg.messageKind, text: 'Check @0002 and @0814.', senderRunId: 'original', messages: [firstMsg, secondMsg] }}
      />
      <SupervisorCardStack run={hostRun} projectId="owner" />
    </>,
  )
  // Await the control mention assigned at `earlier` so both lookups have settled before checking `@0814`.
  expect(await screen.findAllByRole('link', { name: '@0002' })).toHaveLength(2)
  expect(batched.queryAllByRole('link', { name: '@0814' })).toHaveLength(0)
  batched.unmount()

  wrap(
    <ConversationCardBody
      runId="original" heading="Request" explanations={[]}
      batch={{ id: 'b-later', kind: secondMsg.messageKind, text: 'Check @0002 and @0814.', senderRunId: 'original', messages: [secondMsg] }}
    />,
  )
  const separateLinks = await screen.findAllByRole('link', { name: '@0814' })
  expect(separateLinks).toHaveLength(1)
  expect(separateLinks[0]?.getAttribute('href')).toBe('/p/owner/tasks/target')
})
