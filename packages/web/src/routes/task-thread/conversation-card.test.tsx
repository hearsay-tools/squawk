import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { WorkerConversationGroup } from './conversation-card'
import { ConversationNavigation, ConversationViewerParent } from './conversation-navigation'
import { THREAD_CONVERSATION_PENDING_STATUSES, type ThreadConversationMessage } from './thread-state'

// real-clock: the card formats the stamps it is given and never reads the clock.
const at = '2026-10-30T12:00:00.000Z'
const message = (extra: Partial<ThreadConversationMessage> = {}): ThreadConversationMessage => ({
  kind: 'conversation', id: 'event-1', messageId: 'message-1', text: 'Check the parser',
  senderRunId: 'parent', recipientRunId: 'worker', messageKind: 'request', delivery: 'delivered',
  ...extra,
})
function show(messages: ThreadConversationMessage[], text = 'Check the parser', viewer: { runId: string; parentRunId?: string } = { runId: 'parent' }, loaded: readonly ThreadConversationMessage[] = [], navigate: (target: unknown) => void = () => {}) {
  const navigation = { targets: new Map(loaded.map((target, rowIndex) => [target.messageId, { message: target, rowKey: target.id, rowIndex }])), replies: new Map(), navigate }
  return render(<MemoryRouter><ConversationNavigation.Provider value={navigation}><ConversationViewerParent.Provider value={viewer.parentRunId}><WorkerConversationGroup runId={viewer.runId} taskTitles={{ worker: 'Worker', other: 'Other', parent: 'Parent', nested: { title: 'Review', squawkCode: '0814.2.1' } }} recipientBackends={{ worker: 'claude' }} block={{
    kind: 'worker-conversation', id: 'block', batches: [{
      id: 'batch', kind: messages[0]?.messageKind ?? 'request', text, senderRunId: messages[0]?.senderRunId ?? 'parent', messages,
    }],
  }} /></ConversationViewerParent.Provider></ConversationNavigation.Provider></MemoryRouter>)
}
const slot = (name: string) => document.querySelector<HTMLElement>(`[data-slot="${name}"]`)
const toggle = () => slot('conversation-body-toggle')!
const unfold = () => fireEvent.click(toggle())
function detailRows() {
  unfold()
  fireEvent.click(screen.getByRole('button', { name: 'Technical details' }))
  const rows = [...document.querySelectorAll('dl > div')].filter(row => row.querySelector('dt'))
  return rows.map(row => [row.querySelector('dt')?.textContent, row.querySelector('dd')?.textContent])
}
afterEach(cleanup)

it('shows every recorded envelope field in the technical details', () => {
  show([message({ relationship: 'peer', requestId: 'request-1', outcome: { status: 'replied', replyId: 'reply-1' },
    state: 'accepted', createdAt: at, deliveredAt: at, recordedAt: at, resumed: true, deadline: at, requestHash: 'hash-1' })])
  expect(detailRows()).toEqual([
    ['Message: ', 'message-1'], ['Sender: ', 'parent'], ['Recipient: ', 'worker'], ['Relationship: ', 'peer'],
    ['Delivery: ', 'Delivered'], ['Request: ', 'request-1'], ['Reply: ', 'reply-1'], ['State: ', 'accepted'],
    ['Created: ', at], ['Opening turn completed: ', at], ['Event recorded: ', at],
    ['Continuation: ', 'Requested by parent with this instruction'], ['Deadline: ', at], ['Hash: ', 'hash-1'],
  ])
})

it('omits absent envelope fields and labels an ordinary delivery acknowledgement', () => {
  show([message({ deliveredAt: at })])
  expect(detailRows()).toEqual([
    ['Message: ', 'message-1'], ['Sender: ', 'parent'], ['Recipient: ', 'worker'], ['Delivery: ', 'Delivered'],
    ['Delivery acknowledged: ', at],
  ])
})

it('folds a request to several recipients into one row and lists each recipient when unfolded', () => {
  show([message({ createdAt: at }), message({ id: 'event-2', messageId: 'message-2', recipientRunId: 'other', createdAt: at }),
    message({ id: 'event-3', messageId: 'message-3', createdAt: at })])
  expect(screen.getByRole('button', { name: 'Request to 2 workers' })).toBe(toggle())
  expect(screen.queryByRole('link')).toBeNull()
  expect(slot('conversation-recipients')).toBeNull()
  expect(document.querySelectorAll('time')).toHaveLength(1)
  unfold()
  const recipients = within(slot('conversation-recipients')!)
  expect(recipients.getAllByRole('link', { name: /^(Worker|Other)$/ }).map(link => link.getAttribute('href'))).toEqual(['/tasks/worker', '/tasks/other', '/tasks/worker'])
  expect(slot('conversation-recipients')!.querySelectorAll('time')).toHaveLength(3)
  expect(slot('conversation-text')?.textContent).toBe('Check the parser')
  unfold()
  expect(slot('conversation-text')).toBeNull()
})

it.each([undefined, 'invalid', at])('renders a single message with timestamp %s', createdAt => {
  show([message(createdAt === undefined ? {} : { createdAt })])
  expect(document.querySelectorAll('time')).toHaveLength(createdAt === at ? 1 : 0)
  unfold()
  expect(screen.queryByText(/outside loaded history/)).toBeNull()
})

it('renders an empty batch without inventing a recipient or timestamp', () => {
  show([])
  expect(screen.queryByRole('link')).toBeNull()
  expect(document.querySelector('time')).toBeNull()
  unfold()
  expect(slot('conversation-text')?.textContent).toBe('Check the parser')
})

describe('the folded row (hearsay-tools/squawk#5093)', () => {
  it.each([
    ['request', 'parent', 'worker', 'Request to worker Worker'],
    ['reply', 'worker', 'parent', 'Reply from worker Worker'],
    ['progress', 'worker', 'parent', 'Progress from worker Worker'],
    ['follow-up', 'parent', 'worker', 'Follow-up to worker Worker'],
  ] as const)('folds a %s message to its first line and unfolds to the full text', (messageKind, senderRunId, recipientRunId, name) => {
    show([message({ messageKind, senderRunId, recipientRunId })], '\nLane A **done**.\n\nThirteen files changed.')
    expect(screen.getByRole('button', { name })).toBe(toggle())
    expect(toggle().getAttribute('aria-expanded')).toBe('false')
    expect(slot('conversation-first-line')?.textContent).toBe('Lane A done.')
    expect(slot('conversation-body')?.textContent).toBe('')
    unfold()
    expect(toggle().getAttribute('aria-expanded')).toBe('true')
    expect(slot('conversation-text')?.textContent).toContain('Thirteen files changed.')
  })

  it.each([['parent', 'nested'], ['nested', 'parent']])('shows the counterpart code for %s to %s', (senderRunId, recipientRunId) => {
    show([message({ senderRunId, recipientRunId })])
    const link = screen.getByRole('link', { name: '0814.2.1 Review' })
    expect(link.getAttribute('title')).toBe('Review')
    expect(link.getAttribute('href')).toBe('/tasks/nested')
  })

  it('names a peer in the heading words', () => {
    show([message({ relationship: 'peer' })])
    expect(screen.getByRole('button', { name: 'Request to peer Worker' })).toBeTruthy()
    expect(slot('worker-conversation-card')?.dataset.relationship).toBe('peer')
  })

  it.each([
    ['progress', 'worker', 'parent', 'Progress to parent Parent'],
    ['reply', 'parent', 'worker', 'Reply from parent Parent'],
  ] as const)('names the parent on a worker\'s own thread: %s', (messageKind, senderRunId, recipientRunId, name) => {
    show([message({ messageKind, senderRunId, recipientRunId })], 'Lane A done.', { runId: 'worker', parentRunId: 'parent' })
    expect(screen.getByRole('button', { name })).toBe(toggle())
  })

  it('puts the first line on its own line under the heading at every width, and keeps the full name on hover', () => {
    show([message()])
    const row = slot('conversation-row')!
    const firstLine = slot('conversation-first-line')!
    expect(row.className.split(' ')).toContain('flex-wrap')
    expect(slot('conversation-second-line')?.className.split(' ')).toEqual(expect.arrayContaining(['order-last', 'basis-full']))
    expect(firstLine.className.split(' ')).toContain('flex-1')
    // A phone gives the other task's name the full width of a line of its own (hearsay-tools/squawk#5130).
    expect(row.querySelector('[data-slot="conversation-counterpart-names"]')?.className.split(' ')).toEqual(expect.arrayContaining(['flex-1', 'max-md:order-1', 'max-md:basis-full']))
    expect(row.className + firstLine.className).not.toContain('@max-[560px]')
    expect(screen.getByRole('link', { name: 'Worker' }).getAttribute('title')).toBe('Worker')
    unfold()
    expect(slot('conversation-second-line')?.className.split(' ')).toContain('hidden')
  })

  it('shows no first line for a message without text', () => {
    show([message()], ' \n')
    expect(slot('conversation-first-line')?.textContent).toBe('')
  })

  it('opens the other task from its link without toggling the fold', () => {
    show([message()])
    const link = screen.getByRole('link', { name: 'Worker' })
    expect(link.getAttribute('href')).toBe('/tasks/worker')
    expect(toggle().contains(link)).toBe(false)
    fireEvent.click(link)
    expect(toggle().getAttribute('aria-expanded')).toBe('false')
  })

  it('shows a status only when it is news', () => {
    show([message({ outcome: { status: 'replied' } })])
    expect(slot('conversation-outcome')?.textContent).toBe('Replied')
    expect(slot('conversation-outcome')?.querySelector('[data-slot="status-dot"]')?.getAttribute('data-tone')).toBe('success')
    cleanup()
    show([message({ messageKind: 'progress', delivery: 'consumed' })])
    expect(slot('conversation-outcome')).toBeNull()
    expect(slot('worker-conversation-card')?.textContent).not.toMatch(/Delivered|Read/)
  })

  it('keeps the reason of a message that was not delivered on the folded row', () => {
    show([message({ delivery: 'not-delivered', state: 'destroyed' })])
    expect(slot('conversation-outcome')?.textContent).toBe('Not delivered')
    expect(slot('conversation-body')?.textContent).toBe('')
    expect(slot('conversation-delivery-explanation')?.textContent).toBe('Not delivered. This worker was destroyed.')
  })

  it('keeps a reason on a folded row that was not delivered without a recorded cause', () => {
    show([message({ delivery: 'not-delivered', state: 'accepted' })])
    expect(slot('conversation-outcome')?.textContent).toBe('Not delivered')
    expect(slot('conversation-delivery-explanation')?.textContent).toBe('Not delivered. The recipient did not receive this message.')
  })

  it('draws a pending request as a steady amber ring, so its contrast never dims', () => {
    const [pending] = THREAD_CONVERSATION_PENDING_STATUSES
    show([message({ outcome: { status: pending } })])
    const dot = slot('conversation-outcome')?.querySelector<HTMLElement>('[data-slot="status-dot"]')
    expect([dot?.dataset.tone, dot?.dataset.shape, dot?.dataset.pulse]).toEqual(['pending', 'ring', undefined])
  })

  it('moves the queued explanation into the unfolded message', () => {
    show([message({ messageKind: 'progress', delivery: 'queued' })])
    expect(slot('conversation-outcome')?.textContent).toBe('Queued')
    expect(slot('conversation-delivery-explanation')).toBeNull()
    unfold()
    expect(slot('conversation-delivery-explanation')?.textContent).toContain('Queued for delivery')
  })

  it('tells the history of an unfolded message in one line', () => {
    show([message({ createdAt: at, deliveredAt: at, outcome: { status: 'replied', observedAt: '2026-10-30T12:01:00.000Z' } })])
    expect(slot('conversation-history')).toBeNull()
    unfold()
    expect(slot('conversation-history')?.textContent).toMatch(/^Sent \d\d:\d\d · delivered \d\d:\d\d · replied \d\d:\d\d, after 1m 00s$/)
  })

  it('summarises the outcomes of a request to several recipients', () => {
    // oxlint-disable-next-line cez/test-enum-literal -- a request's reply outcome, not a run or wait status
    const pending = message({ id: 'event-2', messageId: 'message-2', recipientRunId: 'other', outcome: { status: 'pending' } })
    show([message({ outcome: { status: 'replied' } }), pending])
    expect(slot('conversation-outcome')?.textContent).toBe('1 of 2 replied')
    unfold()
    expect([...slot('conversation-recipients')!.querySelectorAll('[data-slot="conversation-outcome"]')].map(el => el.textContent)).toEqual(['Replied', 'Pending'])
  })

  it('tells the history of each recipient of a request to several recipients', () => {
    // oxlint-disable-next-line cez/test-enum-literal -- a request's reply outcome, not a run or wait status
    const pending = message({ id: 'event-2', messageId: 'message-2', recipientRunId: 'other', createdAt: at, deliveredAt: at, deadline: '2026-10-30T12:10:00.000Z', outcome: { status: 'pending' } })
    show([message({ createdAt: at, deliveredAt: at, outcome: { status: 'replied', observedAt: '2026-10-30T12:01:00.000Z' } }), pending])
    unfold()
    const histories = [...slot('conversation-recipients')!.querySelectorAll('li > [data-slot="conversation-history"]')].map(el => el.textContent)
    expect(histories).toHaveLength(2)
    // The send time stays beside the recipient, so the history starts at the delivery.
    expect(histories[0]).toMatch(/^delivered \d\d:\d\d · replied \d\d:\d\d, after 1m 00s$/)
    expect(histories[1]).toMatch(/^delivered \d\d:\d\d · waiting for a reply, deadline \d\d:\d\d$/)
    expect(slot('conversation-recipients')!.querySelectorAll('time')).toHaveLength(2)
  })
})

describe('folded row cues (hearsay-tools/squawk#5122)', () => {
  const cue = () => slot('conversation-fold-cue')
  const sentRequest = message({ messageId: 'request-1', createdAt: at })

  it('points a folded reply back to the time of its request, in words for a screen reader', () => {
    show([message({ id: 'event-2', messageId: 'reply-1', messageKind: 'reply', requestId: 'request-1', senderRunId: 'worker', recipientRunId: 'parent' })], 'Done.', undefined, [sentRequest])
    expect(cue()?.querySelector('[aria-hidden]')?.textContent).toMatch(/^Re: \d\d:\d\d$/)
    expect(cue()?.querySelector('.sr-only')?.textContent).toMatch(/^answers the request from \d\d:\d\d$/)
    unfold()
    expect(cue()).toBeNull()
  })

  it('shows no reply cue when the request is not loaded', () => {
    show([message({ messageKind: 'reply', requestId: 'request-1', senderRunId: 'worker', recipientRunId: 'parent' })])
    expect(cue()).toBeNull()
  })

  it('shows the deadline of a pending request beside its status', () => {
    // oxlint-disable-next-line cez/test-enum-literal -- a request's reply outcome, not a run or wait status
    show([message({ deadline: '2026-10-30T12:10:00.000Z', outcome: { status: 'pending' } })])
    expect(slot('conversation-outcome')?.textContent).toBe('Pending')
    expect(cue()?.textContent).toMatch(/^due \d\d:\d\ddeadline \d\d:\d\d$/)
    // One group that never wraps: `○ Pending · due 14:56` (hearsay-tools/squawk#5130).
    const group = slot('conversation-fold-status')!
    expect(group.className.split(' ')).toEqual(expect.arrayContaining(['shrink-0', 'whitespace-nowrap']))
    expect(group.contains(slot('conversation-outcome'))).toBe(true)
    expect(group.contains(cue())).toBe(true)
    expect(group.textContent).toMatch(/^Pending·due \d\d:\d\d/)
    cleanup()
    // oxlint-disable-next-line cez/test-enum-literal -- a request's reply outcome, not a run or wait status
    show([message({ outcome: { status: 'pending' } })])
    expect(cue()).toBeNull()
  })

  it('gives the preview up to two lines at every width and a phone a 44px row', () => {
    show([message()])
    expect(slot('conversation-row')?.className.split(' ')).toContain('max-md:min-h-tap')
    const preview = slot('conversation-first-line')!.firstElementChild!.className.split(' ')
    expect(preview).toEqual(expect.arrayContaining(['line-clamp-2', 'whitespace-normal', '[&_*]:whitespace-normal']))
    expect(preview).not.toContain('truncate')
    expect(preview.some(name => name.startsWith('max-md:'))).toBe(false)
  })

  it('puts the status group on a line of its own under the full-width preview on a phone (hearsay-tools/squawk#5142)', () => {
    // oxlint-disable-next-line cez/test-enum-literal -- a request's reply outcome, not a run or wait status
    show([message({ deadline: '2026-10-30T12:10:00.000Z', outcome: { status: 'pending' } })])
    expect(slot('conversation-second-line')!.className.split(' ')).toContain('max-md:flex-wrap')
    expect(slot('conversation-first-line')!.className.split(' ')).toContain('max-md:basis-full')
    expect(slot('conversation-fold-status')!.className.split(' ')).toEqual(expect.arrayContaining(['max-md:basis-full', 'max-md:ms-0']))
  })

  it('pulls the 44px counterpart link up under the heading on a phone, never over the preview', () => {
    show([message()])
    const names = slot('conversation-counterpart-names')!.className.split(' ')
    expect(names).toContain('max-md:[&_a]:mt-[-12px]')
    expect(names.some(name => /\b(my|mb)-/.test(name))).toBe(false)
  })

  it('makes Re: HH:MM a button to the loaded request, above the fold target', () => {
    const navigate = vi.fn()
    show([message({ id: 'event-2', messageId: 'reply-1', messageKind: 'reply', requestId: 'request-1', senderRunId: 'worker', recipientRunId: 'parent' })], 'Done.', undefined, [sentRequest], navigate)
    const jump = cue()!
    expect(jump.tagName).toBe('BUTTON')
    expect(jump.className.split(' ')).toEqual(expect.arrayContaining(['relative', 'z-10', 'min-h-[28px]', 'touch:min-h-tap']))
    // On a phone the words sit at the top of the 44px box, level with the status: no empty space
    // above the line; the box reaches into the row's bottom padding (hearsay-tools/squawk#5158).
    expect(jump.className.split(' ')).toEqual(expect.arrayContaining(['max-md:items-start', 'max-md:-mb-1.5']))
    expect(slot('conversation-fold-status')!.className.split(' ')).toContain('max-md:items-start')
    // No pseudo-element hit area: it would reach over the preview above it.
    expect(jump.className).not.toMatch(/before:/)
    expect(jump.getAttribute('title')).toMatch(/^Go to the request from \d\d:\d\d$/)
    fireEvent.click(jump)
    expect(navigate).toHaveBeenCalledWith(expect.objectContaining({ message: sentRequest }))
    expect(toggle().getAttribute('aria-expanded')).toBe('false')
  })

  it('keeps the due time of a pending request as text', () => {
    // oxlint-disable-next-line cez/test-enum-literal -- a request's reply outcome, not a run or wait status
    show([message({ deadline: '2026-10-30T12:10:00.000Z', outcome: { status: 'pending' } })], undefined, undefined, [sentRequest])
    expect(cue()!.tagName).toBe('SPAN')
  })

  it('draws the 3px accent rail in both themes', () => {
    show([message()])
    const classes = slot('worker-conversation-card')!.className.split(' ')
    expect(classes).toEqual(expect.arrayContaining(['border-s-[3px]', 'border-s-message-outbound-accent']))
    expect(classes.join(' ')).not.toContain('html:not(.light)')
  })
})
