import { act, render } from '@testing-library/react'
import type { ReactNode } from 'react'
import { describe, expect, it } from 'vitest'

import { SessionHeaderContext, useRequestSessionAgent, useSessionAgentRequests, useSessionHeaderSlots } from './session-header'

/** The layout outlives a task switch (hearsay-tools/squawk#4726): a subagent row asks for a sheet
 *  before Session mounts, and only that task's Session opens it. */
describe('subagent requests from outside Session', () => {
  function Layout({ children }: { children: ReactNode }) {
    const slots = useSessionHeaderSlots()
    return <SessionHeaderContext.Provider value={slots.value}>{children}</SessionHeaderContext.Provider>
  }
  let request: (agentId: string) => void = () => {}
  function Row({ runId }: { runId: string }) {
    request = useRequestSessionAgent(runId)
    return null
  }
  function Session({ runId, opened }: { runId: string; opened: string[] }) {
    useSessionAgentRequests(runId, (agentId) => opened.push(`${runId}:${agentId}`))
    return null
  }

  it('opens the agent in the same task\'s Session when it mounts', () => {
    const opened: string[] = []
    const view = render(<Layout><Row runId="a" /></Layout>)
    act(() => request('agent-1'))
    view.rerender(<Layout><Row runId="a" /><Session runId="a" opened={opened} /></Layout>)
    expect(opened).toEqual(['a:agent-1'])
  })

  it('another task\'s Session ignores the request and ends it', () => {
    const opened: string[] = []
    const view = render(<Layout><Row runId="a" /></Layout>)
    act(() => request('agent-1'))
    view.rerender(<Layout><Session key="b" runId="b" opened={opened} /></Layout>)
    expect(opened).toEqual([])
    view.rerender(<Layout><Session key="a" runId="a" opened={opened} /></Layout>)
    expect(opened).toEqual([])
  })

  it('opens the agent at once while Session is mounted', () => {
    const opened: string[] = []
    render(<Layout><Row runId="a" /><Session runId="a" opened={opened} /></Layout>)
    act(() => request('agent-2'))
    expect(opened).toEqual(['a:agent-2'])
  })
})
