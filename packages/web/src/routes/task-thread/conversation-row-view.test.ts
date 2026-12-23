// @vitest-environment node
import type { ApiRun } from '@open-mercato/cezar-api-client'
import { describe, expect, it } from 'vitest'

import {
  conversationBatchStatusView,
  conversationCounterpartRole,
  conversationFirstLine,
  conversationHeading,
  conversationHistory,
  conversationRecipientCount,
  conversationStatusView,
  viewerParentRunId,
} from './conversation-presentation'
import { clockLabel } from './thread-time'
import type { ThreadConversationMessage } from './thread-state'

// real-clock: the helpers format the stamps they are given and never read the clock.
type Outcome = NonNullable<ThreadConversationMessage['outcome']>
const outcome = (status: Outcome['status'], observedAt?: string): Outcome => ({ status, ...(observedAt ? { observedAt } : {}) })
const sent = '2026-12-07T15:47:00.000Z'
const delivered = '2026-12-07T15:47:09.000Z'
const repliedAt = '2026-12-07T15:48:12.000Z'
const deadline = '2026-12-07T15:57:00.000Z'

describe('the folded row heading (hearsay-tools/squawk#5093)', () => {
  it.each([
    ['request', 'outbound', 'worker', 'Request', 'to worker'],
    ['reply', 'inbound', 'worker', 'Reply', 'from worker'],
    ['progress', 'outbound', 'parent', 'Progress', 'to parent'],
    ['reply', 'inbound', 'parent', 'Reply', 'from parent'],
    ['progress', 'inbound', 'peer', 'Progress', 'from peer'],
    ['follow-up', 'outbound', 'peer', 'Follow-up', 'to peer'],
    ['request', 'outbound', undefined, 'Request', 'to'],
  ] as const)('names a %s %s message to a %s', (kind, direction, role, kindWord, relation) => {
    expect(conversationHeading(kind, direction, role)).toEqual({ kind: kindWord, relation })
  })

  it.each([
    [true, 'parent-run', 'peer'],
    [false, 'parent-run', 'parent'],
    [false, 'worker-run', 'worker'],
  ] as const)('names the counterpart role of a message (peer %s, counterpart %s)', (peer, counterpart, role) => {
    expect(conversationCounterpartRole(peer, counterpart, 'parent-run')).toBe(role)
  })

  it('names every family counterpart a worker when the viewer has no parent', () => {
    expect(conversationCounterpartRole(false, 'worker-run', undefined)).toBe('worker')
  })

  it('reads the viewer\'s parent from a worker\'s delegation: its supervisor, else the family root', () => {
    expect(viewerParentRunId({ delegation: { role: 'worker', parentRunId: 'parent-run' } as ApiRun['delegation'] })).toBe('parent-run')
    expect(viewerParentRunId({ delegation: { role: 'worker', parentRunId: 'family-root', supervisorRunId: 'supervisor' } as ApiRun['delegation'] })).toBe('supervisor')
    expect(viewerParentRunId({ delegation: { role: 'root' } as ApiRun['delegation'] })).toBeUndefined()
    expect(viewerParentRunId({})).toBeUndefined()
  })

  it('counts several recipients by their relationship', () => {
    expect(conversationRecipientCount(3, false)).toBe('3 workers')
    expect(conversationRecipientCount(2, true)).toBe('2 peers')
  })
})

describe('the first line of a message', () => {
  it.each([
    ['Check the parser\nThen report', 'Check the parser'],
    ['\n\n  Lane A done.  \nDetails', 'Lane A done.'],
    ['```ts\nconst a = 1\n```', 'const a = 1'],
    ['~~~\nplain\n~~~', 'plain'],
    ['', ''],
    [' \n\t\n', ''],
  ])('reads %j as %j', (text, line) => {
    expect(conversationFirstLine(text)).toBe(line)
  })
})

describe('the folded row status', () => {
  it.each([
    ['pending', 'Pending', 'pending', 'ring', false],
    ['replied', 'Replied', 'success', 'filled', false],
    ['replied-late', 'Replied late', 'pending', 'filled', false],
    ['cancelled', 'Cancelled', 'neutral', 'filled', false],
    ['sender-closed', 'Sender closed', 'neutral', 'filled', false],
    ['human-fallback', 'Sent to a human', 'info', 'filled', false],
    ['timed-out', 'Timed out', 'danger', 'filled', false],
    ['completed-without-reply', 'Completed without reply', 'danger', 'filled', false],
    ['failed', 'Failed', 'danger', 'filled', false],
    ['destroyed', 'Destroyed', 'danger', 'filled', false],
    ['deleted', 'Recipient deleted', 'danger', 'filled', false],
  ] as const)('shows the %s outcome', (status, label, tone, shape, pulse) => {
    expect(conversationStatusView({ delivery: 'delivered', outcome: outcome(status) })).toEqual({ label, tone, shape, pulse })
  })

  it('shows a delivery only when it is news', () => {
    expect(conversationStatusView({ delivery: 'delivered' })).toBeUndefined()
    expect(conversationStatusView({ delivery: 'consumed' })).toBeUndefined()
    expect(conversationStatusView({ delivery: 'queued' })).toEqual({ label: 'Queued', tone: 'neutral', shape: 'ring', pulse: false })
    expect(conversationStatusView({ delivery: 'not-delivered' })).toEqual({ label: 'Not delivered', tone: 'danger', shape: 'filled', pulse: false })
  })

  it('keeps the recorded outcome of a request over its delivery', () => {
    expect(conversationStatusView({ delivery: 'queued', outcome: outcome('pending') })?.label).toBe('Pending')
  })
})

describe('the status of a request to several recipients', () => {
  const batch = (...statuses: (Outcome['status'] | undefined)[]) => statuses.map(status => (status ? { outcome: outcome(status) } : {}))

  it('waits while one recipient is pending', () => {
    expect(conversationBatchStatusView(batch('replied', 'replied-late', 'pending'))).toEqual({ label: '2 of 3 replied', tone: 'pending', shape: 'ring', pulse: false })
  })

  it('is green when every recipient replied', () => {
    expect(conversationBatchStatusView(batch('replied', 'replied'))).toEqual({ label: '2 of 2 replied', tone: 'success', shape: 'filled', pulse: false })
  })

  it('is red when none is pending and one did not reply', () => {
    expect(conversationBatchStatusView(batch('replied', 'timed-out', undefined))).toEqual({ label: '1 of 3 replied', tone: 'danger', shape: 'filled', pulse: false })
  })

  it('has no summary without a recorded outcome', () => {
    expect(conversationBatchStatusView(batch(undefined, undefined))).toBeUndefined()
    expect(conversationBatchStatusView([])).toBeUndefined()
  })
})

describe('the history line of an unfolded message', () => {
  const text = (parts: ReturnType<typeof conversationHistory>) => parts.map(part => `${part.strong ? `*${part.strong}*` : ''}${part.text}`).join(' · ')

  it('tells a replied request from sent to reply', () => {
    expect(text(conversationHistory({ delivery: 'delivered', createdAt: sent, deliveredAt: delivered, outcome: outcome('replied', repliedAt) }, 'outbound')))
      .toBe(`Sent ${clockLabel(sent)} · delivered ${clockLabel(delivered)} · *replied* ${clockLabel(repliedAt)}, after 1m 12s`)
  })

  it('names the deadline of a pending request, by direction', () => {
    const pending = { delivery: 'delivered', createdAt: sent, deliveredAt: delivered, deadline, outcome: outcome('pending') } as const
    expect(text(conversationHistory(pending, 'outbound'))).toContain(`*waiting for a reply*, deadline ${clockLabel(deadline)}`)
    expect(text(conversationHistory(pending, 'inbound'))).toContain(`*no reply sent yet*, deadline ${clockLabel(deadline)}`)
    expect(text(conversationHistory({ ...pending, deadline: undefined }, 'outbound'))).toMatch(/\*waiting for a reply\*$/)
  })

  it('says a failed outcome in plain words, with its time when recorded', () => {
    expect(text(conversationHistory({ delivery: 'delivered', createdAt: sent, outcome: outcome('timed-out', deadline) }, 'outbound')))
      .toBe(`Sent ${clockLabel(sent)} · delivered · *timed out* ${clockLabel(deadline)}`)
    expect(text(conversationHistory({ delivery: 'delivered', createdAt: sent, outcome: outcome('replied') }, 'outbound'))).toMatch(/\*replied\*$/)
  })

  it('reports queued, not delivered and read', () => {
    expect(text(conversationHistory({ delivery: 'queued', createdAt: sent }, 'outbound'))).toBe(`Sent ${clockLabel(sent)} · *queued*`)
    expect(text(conversationHistory({ delivery: 'not-delivered', createdAt: sent }, 'outbound'))).toBe(`Sent ${clockLabel(sent)} · *not delivered*`)
    expect(text(conversationHistory({ delivery: 'consumed', createdAt: sent, deliveredAt: delivered, consumedAt: repliedAt }, 'inbound')))
      .toBe(`Sent ${clockLabel(sent)} · delivered ${clockLabel(delivered)} · read ${clockLabel(repliedAt)}`)
  })

  it('drops a time it cannot read and falls back to the recorded time', () => {
    expect(text(conversationHistory({ delivery: 'delivered', createdAt: 'invalid', deliveredAt: undefined }, 'inbound'))).toBe('Sent · delivered')
    expect(text(conversationHistory({ delivery: 'delivered', recordedAt: sent }, 'inbound'))).toBe(`Sent ${clockLabel(sent)} · delivered`)
  })

  it('points a reply at the request it answers when that request is loaded', () => {
    expect(text(conversationHistory({ delivery: 'delivered', createdAt: repliedAt }, 'inbound', sent))).toMatch(new RegExp(`answers the request from ${clockLabel(sent)}$`))
    expect(text(conversationHistory({ delivery: 'delivered', createdAt: repliedAt }, 'inbound', undefined))).not.toContain('answers')
  })
})
