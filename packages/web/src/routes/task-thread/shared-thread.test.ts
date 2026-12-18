// @vitest-environment node
// real-clock: event timestamps are compared only for equality between full and incremental reductions
import type { RunEvent } from '@open-mercato/cezar-api-client'
import { describe, expect, it } from 'vitest'

import { reduceThreadOnce } from './shared-thread'
import { reduceThread } from './thread-state'

const at = (seq: number, type: string, rest: Record<string, unknown> = {}): RunEvent => ({
  seq,
  ts: `2026-07-30T00:00:${String(seq).padStart(2, '0')}.000Z`,
  type,
  ...rest,
})

describe('reduceThreadOnce incremental reduction', () => {
  it('reuses finished turn and items references when live frames append to the tail turn', () => {
    const base: RunEvent[] = [
      at(1, 'turn.started', { turnId: 't1' }),
      at(2, 'item.completed', { item: { kind: 'message', id: 'm1', role: 'assistant', text: 'First turn answer.' } }),
      at(3, 'turn.completed', { turnId: 't1', stopReason: 'end_turn' }),
      at(4, 'user-message', { text: 'Second turn' }),
      at(5, 'turn.started', { turnId: 't2' }),
      at(6, 'item.started', { item: { kind: 'message', id: 'm2', role: 'assistant', text: 'Hel' } }),
    ]
    const first = reduceThreadOnce(base, true)
    expect(first).toEqual(reduceThread(base, { activeTurn: true }))

    const withDelta: RunEvent[] = [...base, at(7, 'item.delta', { itemId: 'm2', field: 'text', delta: 'lo' })]
    const second = reduceThreadOnce(withDelta, true)
    expect(second).toEqual(reduceThread(withDelta, { activeTurn: true }))
    // Untouched earlier turn keeps both its ThreadTurn and items array identity.
    expect(second.turns[0]).toBe(first.turns[0])
    expect(second.turns[0]!.items).toBe(first.turns[0]!.items)
    // Live turn updates without mutating the earlier snapshot.
    expect(second.turns[1]).not.toBe(first.turns[1])
    expect((first.turns[1]!.items[0] as { text?: string }).text).toBe('Hel')
    expect((second.turns[1]!.items[0] as { text?: string }).text).toBe('Hello')
  })

  it('invalidates only the affected earlier turn on cross-turn mutations without mutating prior snapshots', () => {
    const base: RunEvent[] = [
      at(1, 'turn.started', { turnId: 't1' }),
      at(2, 'item.completed', { item: { kind: 'message', id: 'm1', role: 'assistant', text: 'Untouched turn.' } }),
      at(3, 'turn.completed', { turnId: 't1', stopReason: 'end_turn' }),
      at(4, 'user-message', { text: 'Ask me' }),
      at(5, 'turn.started', { turnId: 't2' }),
      at(6, 'ask.requested', {
        requestId: 'ask-1',
        questions: [{ id: 'q1', header: 'Choice', question: 'Continue?', options: [{ label: 'Yes' }] }],
      }),
      at(7, 'permission.requested', {
        requestId: 'perm-1',
        title: 'Run shell',
        options: [{ id: 'allow', label: 'Allow', kind: 'allow_once' }],
      }),
    ]
    const before = reduceThreadOnce(base, true)
    expect(before).toEqual(reduceThread(base, { activeTurn: true }))

    const answered: RunEvent[] = [
      ...base,
      at(8, 'turn.completed', { turnId: 't2', stopReason: 'end_turn' }),
      at(9, 'user-message', { text: 'Yes' }),
    ]
    const after = reduceThreadOnce(answered, true)
    expect(after).toEqual(reduceThread(answered, { activeTurn: true }))

    // Turn 0 stayed completely untouched.
    expect(after.turns[0]).toBe(before.turns[0])
    // Turn 1 had its ask answered and its permission expired, so it got a fresh snapshot while the old snapshot stayed intact.
    expect(after.turns[1]).not.toBe(before.turns[1])
    const oldAsk = before.turns[1]!.items.find((item) => item.kind === 'ask')
    const newAsk = after.turns[1]!.items.find((item) => item.kind === 'ask')
    expect(oldAsk && oldAsk.kind === 'ask' && oldAsk.resolved).toBe(false)
    expect(newAsk && newAsk.kind === 'ask' && newAsk.resolved).toBe(true)
    expect(after.turns[2]?.userMessage?.ask).toBe(newAsk)
    const oldPerm = before.turns[1]!.items.find((item) => item.kind === 'permission')
    const newPerm = after.turns[1]!.items.find((item) => item.kind === 'permission')
    expect(oldPerm && oldPerm.kind === 'permission' && oldPerm.status).toBe('pending')
    expect(newPerm && newPerm.kind === 'permission' && newPerm.status).toBe('expired')
  })

  it('recomputes cleanly when older pages prepend at index 0 or activeTurn toggles', () => {
    const tail: RunEvent[] = [
      at(10, 'turn.started', { turnId: 't2' }),
      at(11, 'item.started', { item: { kind: 'message', id: 'm2', role: 'assistant', text: 'Done HSQ:DONE' } }),
    ]
    const live = reduceThreadOnce(tail, true)
    const idle = reduceThreadOnce(tail, false)
    expect(live).toEqual(reduceThread(tail, { activeTurn: true }))
    expect(idle).toEqual(reduceThread(tail, { activeTurn: false }))

    const prepended: RunEvent[] = [
      at(1, 'turn.started', { turnId: 't1' }),
      at(2, 'item.completed', { item: { kind: 'message', id: 'm1', role: 'assistant', text: 'Earlier turn.' } }),
      ...tail,
    ]
    expect(reduceThreadOnce(prepended, false)).toEqual(reduceThread(prepended, { activeTurn: false }))
  })
})
