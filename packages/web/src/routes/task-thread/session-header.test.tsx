import { act, render } from '@testing-library/react'
import type { ReactNode } from 'react'
import { describe, expect, it } from 'vitest'

import type { RevealAskTarget } from './use-reveal-ask-origin'
import { SessionHeaderContext, useRequestSessionReveal, useSessionHeaderSlots, useSessionRevealRequests } from './session-header'

/** The layout outlives a task switch (hearsay-tools/squawk#4726): the Question view on the whole
 *  page asks Session to reveal the question's place before Session mounts (hearsay-tools/squawk#4711),
 *  and only that task's Session takes the request. */
describe('reveal requests from outside Session', () => {
  function Layout({ children }: { children: ReactNode }) {
    const slots = useSessionHeaderSlots()
    return <SessionHeaderContext.Provider value={slots.value}>{children}</SessionHeaderContext.Provider>
  }
  let request: (target?: RevealAskTarget) => void = () => {}
  function QuestionView({ runId }: { runId: string }) {
    request = useRequestSessionReveal(runId)
    return null
  }
  function Session({ runId, revealed }: { runId: string; revealed: Array<{ runId: string; target?: RevealAskTarget }> }) {
    useSessionRevealRequests(runId, (target) => revealed.push({ runId, ...(target ? { target } : {}) }))
    return null
  }

  it("reveals in the same task's Session when it mounts, preserving the targeted question", () => {
    const revealed: Array<{ runId: string; target?: RevealAskTarget }> = []
    const view = render(<Layout><QuestionView runId="a" /></Layout>)
    act(() => request({ id: 'ask-second', askSeq: 9 }))
    view.rerender(<Layout><QuestionView runId="a" /><Session runId="a" revealed={revealed} /></Layout>)
    expect(revealed).toEqual([{ runId: 'a', target: { id: 'ask-second', askSeq: 9 } }])
  })

  it("another task's Session ignores the request and ends it", () => {
    const revealed: Array<{ runId: string; target?: RevealAskTarget }> = []
    const view = render(<Layout><QuestionView runId="a" /></Layout>)
    act(() => request({ id: 'ask-second', askSeq: 9 }))
    view.rerender(<Layout><Session key="b" runId="b" revealed={revealed} /></Layout>)
    expect(revealed).toEqual([])
    view.rerender(<Layout><Session key="a" runId="a" revealed={revealed} /></Layout>)
    expect(revealed).toEqual([])
  })

  it('reveals at once while Session is mounted', () => {
    const revealed: Array<{ runId: string; target?: RevealAskTarget }> = []
    render(<Layout><QuestionView runId="a" /><Session runId="a" revealed={revealed} /></Layout>)
    act(() => request({ id: 'ask-second', askSeq: 9 }))
    expect(revealed).toEqual([{ runId: 'a', target: { id: 'ask-second', askSeq: 9 } }])
  })
})
