import { describe, expect, it } from 'vitest'

import { activityAgentPath, activityPath, activityTaskPath, activityView, type ActivityView } from './activity-route'

// oxlint-disable-next-line cez/test-enum-literal -- the Activity view's own kinds, not a contract enum
const VIEW = { agent: 'agent', task: 'task' } as const
const agentView = (agentId: string): ActivityView => ({ kind: VIEW.agent, agentId })
const taskView = (taskId: string): ActivityView => ({ kind: VIEW.task, taskId })

describe('the Overview tab\'s sub-path (hearsay-tools/squawk#4712, hearsay-tools/squawk#4713)', () => {
  it('names the list, one subagent or one supervised task', () => {
    expect(activityView('/tasks/r1/overview')).toEqual({ kind: 'list' })
    expect(activityView('/tasks/r1/overview/agent/agent-1')).toEqual(agentView('agent-1'))
    expect(activityView('/tasks/r1/overview/task/w1')).toEqual(taskView('w1'))
    expect(activityView('/p/acme/tasks/r1/overview/task/w1')).toEqual(taskView('w1'))
  })

  it('reads any other sub-path as the list', () => {
    for (const path of ['/tasks/r1/overview/task', '/tasks/r1/overview/task/', '/tasks/r1/overview/task/w1/more', '/tasks/r1/overview/worker/w1', '/tasks/r1/changes', '/tasks/r1/overview/task/%E0%A4%A']) {
      expect(activityView(path)).toEqual({ kind: 'list' })
    }
  })

  it('builds each route, encoding the id, and reads it back', () => {
    expect(activityPath('r1')).toBe('/tasks/r1/overview')
    expect(activityTaskPath('r1', 'w 1/2')).toBe('/tasks/r1/overview/task/w%201%2F2')
    expect(activityView(activityTaskPath('r1', 'w 1/2'))).toEqual(taskView('w 1/2'))
    expect(activityView(activityAgentPath('r1', 'agent 42'))).toEqual(agentView('agent 42'))
  })
})
