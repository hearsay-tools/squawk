// real-clock: assignment and message times compare only to each other, not the current day.
import { makeRunRecord } from '@open-mercato/cezar-api-client/contract/test-factories.testkit'
import { toRunSummary } from '@open-mercato/cezar-api-client/contract/runs'
import { QueryClientProvider } from '@tanstack/react-query'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { afterEach, expect, it, vi } from 'vitest'

import * as api from '@/api/client'
import { createQueryClient } from '@/api/query-client'
import { TaskFileContext } from './file-links'
import { Markdown } from './markdown'

const sentAt = '2026-12-01T10:00:00Z'
function message(text: string) {
  return render(<MemoryRouter><QueryClientProvider client={createQueryClient()}>
    <TaskFileContext value={{ runId: 'original', projectId: 'owner' }}>
      <Markdown breaks sentAt={sentAt}>{text}</Markdown>
    </TaskFileContext>
  </QueryClientProvider></MemoryRouter>)
}

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

it('looks up only explicit mentions in prose, not links, code, paths, email, or numeric fragments', async () => {
  const lookup = vi.spyOn(api, 'lookupSquawkCodes').mockResolvedValue([])
  const { container } = message('0814 @123 @@1111 a@10000 @1234.md @0814/dir @0814.0 @1234.1x `@0814` [@2345](https://example.com/@2345) https://example.com/@1234\n\n```\n@1234\n```')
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
