// @vitest-environment node
import { describe, expect, it } from 'vitest'

import { activityAgentPath, activityPath, activityView, type ActivityView } from './activity-route'

// oxlint-disable-next-line cez/test-enum-literal -- the Activity view's own kind, not a contract enum
const VIEW = { agent: 'agent' } as const
const agentView = (agentId: string): ActivityView => ({ kind: VIEW.agent, agentId })

describe('the Overview tab\'s sub-path (hearsay-tools/squawk#4712, hearsay-tools/squawk#5641)', () => {
  it('names the list or one subagent', () => {
    expect(activityView('/tasks/r1/overview')).toEqual({ kind: 'list' })
    expect(activityView('/tasks/r1/overview/agent/agent-1')).toEqual(agentView('agent-1'))
    expect(activityView('/p/acme/tasks/r1/overview/agent/agent-1')).toEqual(agentView('agent-1'))
  })

  it('reads any other sub-path (including retired task paths) as the list', () => {
    for (const path of ['/tasks/r1/overview/task/w1', '/tasks/r1/overview/agent', '/tasks/r1/overview/agent/', '/tasks/r1/overview/agent/a1/more', '/tasks/r1/overview/worker/w1', '/tasks/r1/changes', '/tasks/r1/overview/agent/%E0%A4%A']) {
      expect(activityView(path)).toEqual({ kind: 'list' })
    }
  })

  it('builds each route, encoding the id, and reads it back', () => {
    expect(activityPath('r1')).toBe('/tasks/r1/overview')
    expect(activityAgentPath('r1', 'agent 42')).toBe('/tasks/r1/overview/agent/agent%2042')
    expect(activityView(activityAgentPath('r1', 'agent 42'))).toEqual(agentView('agent 42'))
  })
})
