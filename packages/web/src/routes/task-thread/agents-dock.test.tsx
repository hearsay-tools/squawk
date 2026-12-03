import { TOOL_STATUSES } from '@open-mercato/cezar-api-client/protocol/ui-events'
import { cleanup, fireEvent, render } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { AgentList } from './agents-dock'
import type { SubagentSummary } from './subagent-dock'

const TOOL_STATUS = Object.fromEntries(TOOL_STATUSES.map(status => [status, status])) as { [Status in (typeof TOOL_STATUSES)[number]]: Status }

afterEach(cleanup)

const agent = (over: Partial<SubagentSummary> = {}): SubagentSummary => ({
  id: 'a',
  title: 'Audit the auth flow',
  status: TOOL_STATUS.running,
  toolCalls: 0,
  ...over,
})

/** Since #402 the rows have no head of their own: the Session activity accordion owns the title,
 *  the odometer and the collapse (`run-activity-dock.test.tsx`). These are the rows. */
const list = () => document.querySelector('[data-slot="agents-list"]')
const rows = () => Array.from(document.querySelectorAll('[data-slot="agent-item"]'))
const glyph = (row: Element) => row.querySelector('[data-slot="agent-glyph"]')!

describe('AgentList — visibility', () => {
  it('renders nothing at all when there is no fan-out', () => {
    render(<AgentList agents={[]} />)
    expect(list()).toBeNull()
  })

})

describe('AgentList — rows', () => {
  it('shows title, type badge, activity and tool count, in stream order', () => {
    render(
      <AgentList
        agents={[
          agent({ id: 'a', title: 'Audit the auth flow', agentType: 'general-purpose', activity: 'Ran npm test', toolCalls: 3 }),
          agent({ id: 'b', title: 'Review the store layer', status: 'completed', toolCalls: 1 }),
        ]}
      />,
    )
    const [first, second] = rows()
    expect(first!.textContent).toContain('Audit the auth flow')
    expect(first!.querySelector('[data-slot="agent-type"]')!.textContent).toBe('general-purpose')
    expect(first!.querySelector('[data-slot="agent-activity"]')!.textContent).toBe('Ran npm test')
    expect(first!.querySelector('[data-slot="agent-tools"]')!.textContent).toBe('3 tools')
    // Singular, because "1 tools" is the kind of detail that makes a UI feel unfinished.
    expect(second!.querySelector('[data-slot="agent-tools"]')!.textContent).toBe('1 tool')
    expect(second!.textContent).toContain('Review the store layer')
  })

  it('renders "starting…" for an agent with no attributed output yet', () => {
    render(<AgentList agents={[agent({ activity: undefined })]} />)
    expect(document.querySelector('[data-slot="agent-activity"]')!.textContent).toBe('starting…')
  })

  it('omits the type badge when the backend declares none (codex)', () => {
    render(<AgentList agents={[agent({ agentType: undefined })]} />)
    expect(document.querySelector('[data-slot="agent-type"]')).toBeNull()
  })

  it('distinguishes status by GLYPH SHAPE, never by color alone', () => {
    render(
      <AgentList
        agents={[
          agent({ id: 'a', status: TOOL_STATUS.running }),
          agent({ id: 'b', status: 'completed' }),
          agent({ id: 'c', status: TOOL_STATUS.failed }),
        ]}
      />,
    )
    const [running, completed, failed] = rows().map(glyph)
    // Reduced motion must silence the pulse.
    expect(running!.classList.contains('motion-reduce:animate-none')).toBe(true)
    // Shapes differ, so the three are told apart without perceiving hue at all.
    const path = (svg: Element) => svg.querySelector('path')!.getAttribute('d')
    expect(new Set([path(running!), path(completed!), path(failed!)]).size).toBe(3)
  })

  it('renders a stalled agent as interrupted', () => {
    render(<AgentList agents={[agent({ status: TOOL_STATUS.running, stalled: true })]} />)
    const svg = glyph(rows()[0]!)
    expect(svg.getAttribute('data-stalled')).toBe('true')
    expect(document.querySelector('[data-slot="agent-activity"]')!.textContent).toBe('never finished')
  })

  it('keeps a stalled agent’s real activity line when it produced one', () => {
    render(
      <AgentList agents={[agent({ status: TOOL_STATUS.running, stalled: true, activity: 'Ran npm test' })]} />,
    )
    expect(document.querySelector('[data-slot="agent-activity"]')!.textContent).toBe('Ran npm test')
  })

})

describe('AgentList — row interaction', () => {
  it('rows are static display when no route is passed', () => {
    render(<AgentList agents={[agent()]} />)
    expect(rows()[0]!.querySelector('a, button')).toBeNull()
  })

  it("rows link to the agent's view inside Activity once a route is passed (hearsay-tools/squawk#4712)", () => {
    const onOpen = vi.fn()
    render(<MemoryRouter><AgentList agents={[agent({ id: 'agent 42' })]} agentHref={(id) => `/tasks/r1/activity/agent/${encodeURIComponent(id)}`} onOpen={onOpen} /></MemoryRouter>)
    const link = rows()[0]!.querySelector('a')!
    expect(link.getAttribute('href')).toBe('/tasks/r1/activity/agent/agent%2042')
    // A link to a view, not a control that opens a dialog.
    expect(link.hasAttribute('aria-haspopup')).toBe(false)
    fireEvent.click(link)
    expect(onOpen).toHaveBeenCalledOnce()
  })
})
