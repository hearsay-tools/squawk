import { RUN_STATUS } from '@open-mercato/cezar-api-client/contract/test-factories.testkit'
import { WAIT_KIND, WAIT_PHASE } from '@open-mercato/cezar-api-client/contract/wait-factories.testkit'
import type { RunSummary } from '@open-mercato/cezar-api-client'
import { QueryClientProvider, type QueryClient } from '@tanstack/react-query'
import { act, cleanup, render } from '@testing-library/react'
import { useEffect } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { createQueryClient } from '@/api/query-client'
import { hasUnsentInput } from '@/lib/version-reload'
import { openHumanWait, openQuestionWait } from '@/test/run-summary-fixture'
import { useAnswerDraft, useDropAnswerDraft, useDropAnsweredDraft } from './answer-draft'
import { dropDraftsWhenAnswered, rowQuestionWaits } from './answered-draft-drop'

const LIST = ['default', 'runs', 'list'] as const

/** A list row: a summary carries `waitingOn`, never `waits`. */
function row(id: string, question: boolean): RunSummary {
  return { id, status: RUN_STATUS.waiting, ...(question ? { waitingOn: { kind: WAIT_KIND.human, shown: true } } : {}) } as unknown as RunSummary
}

const unsubscribes: Array<() => void> = []
afterEach(() => {
  cleanup()
  unsubscribes.splice(0).forEach((stop) => stop())
})

function watch(client: QueryClient) {
  const drop = vi.fn<(runId: string) => void>()
  unsubscribes.push(dropDraftsWhenAnswered(client, drop))
  return drop
}

describe('rowQuestionWaits: questionWaits read from a run-list row', () => {
  it('uses questionWaits when the row carries waits', () => {
    // A shown human wait with no question: waitingOn says human/shown, questionWaits says no.
    const cardless = { ...row('r1', true), waits: [openHumanWait(2)] }
    expect(rowQuestionWaits(cardless)).toBe(false)
    expect(rowQuestionWaits({ ...row('r1', false), waits: [openQuestionWait()] })).toBe(true)
  })

  it('reads the summary projection, a shown human wait, when the row has no waits', () => {
    expect(rowQuestionWaits(row('r1', true))).toBe(true)
    expect(rowQuestionWaits(row('r1', false))).toBe(false)
    expect(rowQuestionWaits({ ...row('r1', false), waitingOn: { kind: WAIT_KIND.human } } as RunSummary)).toBe(false)
  })
})

describe('dropDraftsWhenAnswered', () => {
  it('drops a run whose present row goes from a waiting question to none', () => {
    const client = createQueryClient()
    client.setQueryData(LIST, [row('r1', true), row('r2', true)])
    const drop = watch(client)
    client.setQueryData(LIST, [row('r1', false), row('r2', true)])
    expect(drop.mock.calls).toEqual([['r1']])
  })

  it('never drops for a row that did not show the question waiting, so a lagging row keeps a draft being typed', () => {
    const client = createQueryClient()
    client.setQueryData(LIST, [row('r1', false)])
    const drop = watch(client)
    client.setQueryData(LIST, [row('r1', false)])
    expect(drop).not.toHaveBeenCalled()
  })

  it('keeps the draft of a run absent from the list', () => {
    const client = createQueryClient()
    client.setQueryData(LIST, [row('r1', true)])
    const drop = watch(client)
    client.setQueryData(LIST, [])
    expect(drop).not.toHaveBeenCalled()
  })

  it('follows each list on its own', () => {
    const client = createQueryClient()
    const other = ['other', 'runs', 'list'] as const
    client.setQueryData(other, [row('r1', false)])
    const drop = watch(client)
    client.setQueryData(LIST, [row('r1', true)])
    client.setQueryData(other, [row('r1', false)])
    expect(drop).not.toHaveBeenCalled()
    client.setQueryData(LIST, [row('r1', false)])
    expect(drop.mock.calls).toEqual([['r1']])
  })
})

/** Picks an option on the question card of `r1`, as the card does. */
function PickOption({ askId }: { askId: string }) {
  const { update } = useAnswerDraft('r1', askId)
  useEffect(() => update((draft) => ({ ...draft, selections: { 0: ['date-fns'] } })), [update])
  return null
}

function ShowDraft({ askId }: { askId: string }) {
  const { draft } = useAnswerDraft('r1', askId)
  return <output>{draft.selections[0]?.join(',') ?? 'empty'}</output>
}

describe('the answer draft while no view of its run is mounted (hearsay-tools/squawk#4796)', () => {
  function pickThenLeave(client: QueryClient) {
    const view = render(<QueryClientProvider client={client}><PickOption askId="ask_a" /></QueryClientProvider>)
    expect(hasUnsentInput()).toBe(true)
    view.unmount()
  }

  it('a run-list update in which the question no longer waits drops the draft and its hold', () => {
    const client = createQueryClient()
    client.setQueryData(LIST, [row('r1', true)])
    pickThenLeave(client)
    expect(hasUnsentInput()).toBe(true)
    act(() => { client.setQueryData(LIST, [row('r1', false)]) })
    expect(hasUnsentInput()).toBe(false)
  })

  it('keeps the draft and its hold while the question still waits, and a return restores it', () => {
    const client = createQueryClient()
    client.setQueryData(LIST, [row('r1', true)])
    pickThenLeave(client)
    act(() => { client.setQueryData(LIST, [row('r1', true), row('r2', false)]) })
    expect(hasUnsentInput()).toBe(true)
    const view = render(<QueryClientProvider client={client}><ShowDraft askId="ask_a" /></QueryClientProvider>)
    expect(view.container.textContent).toBe('date-fns')
    view.unmount()
    // Release the hold for the next test.
    act(() => { client.setQueryData(LIST, [row('r1', false)]) })
    expect(hasUnsentInput()).toBe(false)
  })
})

describe('multi-question answer drafts (hearsay-tools/squawk#5232)', () => {
  function TwoQuestionDrafts({
    openIds,
    answeredA = false,
  }: {
    openIds: ReadonlySet<string>
    answeredA?: boolean
  }) {
    const a = useAnswerDraft('r1', 'card_a')
    const b = useAnswerDraft('r1', 'card_b')
    useDropAnswerDraft('r1', 'card_a', answeredA)
    useDropAnsweredDraft('r1', openIds)
    return (
      <div>
        <button type="button" onClick={() => a.update((d) => ({ ...d, selections: { 0: ['Staging'] }, replyText: 'Reply A' }))}>
          edit-a
        </button>
        <button type="button" onClick={() => b.update((d) => ({ ...d, selections: { 0: ['Prod'] }, replyText: 'Reply B' }))}>
          edit-b
        </button>
        <output data-testid="a">{`${a.draft.selections[0]?.join(',') ?? ''}|${a.draft.replyText}`}</output>
        <output data-testid="b">{`${b.draft.selections[0]?.join(',') ?? ''}|${b.draft.replyText}`}</output>
      </div>
    )
  }

  it('keeps independent drafts and reload holds per question card, dropping only the answered card', () => {
    const client = createQueryClient()
    const both = new Set(['card_a', 'card_b'])
    const view = render(
      <QueryClientProvider client={client}>
        <TwoQuestionDrafts openIds={both} />
      </QueryClientProvider>,
    )
    act(() => { view.getByText('edit-a').click() })
    act(() => { view.getByText('edit-b').click() })
    expect(view.getByTestId('a').textContent).toBe('Staging|Reply A')
    expect(view.getByTestId('b').textContent).toBe('Prod|Reply B')
    expect(hasUnsentInput()).toBe(true)

    // Answering card_a drops only card_a; card_b keeps its draft and its unsent-input hold.
    view.rerender(
      <QueryClientProvider client={client}>
        <TwoQuestionDrafts openIds={new Set(['card_b'])} answeredA />
      </QueryClientProvider>,
    )
    expect(view.getByTestId('a').textContent).toBe('|')
    expect(view.getByTestId('b').textContent).toBe('Prod|Reply B')
    expect(hasUnsentInput()).toBe(true)

    // Closing the last open question drops card_b and releases the reload guard.
    view.rerender(
      <QueryClientProvider client={client}>
        <TwoQuestionDrafts openIds={new Set()} answeredA />
      </QueryClientProvider>,
    )
    expect(view.getByTestId('b').textContent).toBe('|')
    expect(hasUnsentInput()).toBe(false)
  })

  it('prunes only the closed blocking card when a nonblocking question card remains open in the run list', () => {
    const client = createQueryClient()
    const blockingCard = { id: 'card_block', kind: 'question', title: 'Block', blocking: true }
    const nonblockingCard = { id: 'card_nonblock', kind: 'question', title: 'Optional', blocking: false }
    const bothCardsRow = { ...row('r1', true), openCards: [blockingCard, nonblockingCard] } as unknown as RunSummary
    const onlyNonblockingRow = { ...row('r1', false), openCards: [nonblockingCard] } as unknown as RunSummary
    const noCardsRow = { ...row('r1', false), openCards: [] } as unknown as RunSummary

    expect(rowQuestionWaits(onlyNonblockingRow)).toBe(true)
    const openPhase = WAIT_PHASE.open
    expect(rowQuestionWaits({
      ...row('r1', false),
      cards: [{ ...nonblockingCard, phase: openPhase }],
    } as unknown as RunSummary)).toBe(true)
    client.setQueryData(LIST, [bothCardsRow])

    const view = render(
      <QueryClientProvider client={client}>
        <PickOption askId="card_block" />
        <PickOption askId="card_nonblock" />
      </QueryClientProvider>,
    )
    view.unmount()
    expect(hasUnsentInput()).toBe(true)

    // Blocking card closes, nonblocking card stays open: prune drops only card_block.
    act(() => { client.setQueryData(LIST, [onlyNonblockingRow]) })
    expect(hasUnsentInput()).toBe(true)
    const afterPrune = render(
      <QueryClientProvider client={client}>
        <ShowDraft askId="card_block" />
        <ShowDraft askId="card_nonblock" />
      </QueryClientProvider>,
    )
    expect(afterPrune.container.textContent).toBe('emptydate-fns')
    afterPrune.unmount()

    // Closing the last open nonblocking card drops its draft and releases the reload guard.
    act(() => { client.setQueryData(LIST, [noCardsRow]) })
    expect(hasUnsentInput()).toBe(false)
  })
})
