import { useCallback, useMemo } from 'react'

import type { ApiRun } from '@open-mercato/cezar-api-client'
import { isSessionOpen } from '@open-mercato/cezar-api-client/contract/run-predicates'
import { BotIcon } from '@/components/design-icons'

import { ActivityBackRow } from './activity-back-row'
import { AskCard } from './ask-card'
import { PermissionCard } from './permission-card'
import { hasLiveSession } from './run-actions'
import { findSubagent, subagentEntries, type SubagentSummary } from './subagent-dock'
import { SessionTranscript, agentTranscriptSections } from './session-transcript'
import type { ThreadAsk, ThreadEntry, ThreadPermission, ThreadState } from './thread-state'
import { useThreadTaskMetadata } from './thread-task-metadata'

/** One subagent of the task, as the Activity tab reads it from the task's history. */
export type ActivityAgent =
  | { state: 'found'; agent: SubagentSummary }
  /** Not in the loaded history, which cannot hold it yet: the current state has not loaded. */
  | { state: 'loading' }
  /** No subagent of the task has this id: the tab shows its list. */
  | { state: 'missing' }

/**
 * The subagent an agent route names (hearsay-tools/squawk#4712). The run's current state holds
 * every spawn, so an id it lacks names no agent of the task once it has loaded
 * (`currentComplete`); until then the agent may still come. The lookup is the row's own: the
 * same summary, with no rule that hides a settled fan-out.
 */
export function findActivityAgent(run: ApiRun, agentId: string, thread: ThreadState, currentThread: ThreadState, currentComplete: boolean): ActivityAgent {
  const runIsTerminal = !isSessionOpen(run) && run.status !== 'queued'
  const agent = findSubagent(currentThread.turns, agentId, runIsTerminal, thread.turns)
  if (agent) return { state: 'found', agent }
  return currentComplete ? { state: 'missing' } : { state: 'loading' }
}

const STATUS_WORDS: Record<SubagentSummary['status'], string> = {
  completed: 'completed',
  failed: 'failed',
  declined: 'declined',
  pending: 'pending',
  running: 'running',
}

/** The agent's kind and state, in words: `subagent · running`, `Explore · completed`. */
export function subagentStateText(agent: SubagentSummary): string {
  const state = agent.stalled === true ? 'never finished' : STATUS_WORDS[agent.status]
  return `${agent.agentType ?? 'subagent'} · ${state}`
}

/**
 * One subagent inside the Activity tab: the back row, then its transcript. The transcript is
 * `SessionTranscript` over `subagentEntries`, as the drill-down was
 * (`.ai/specs/2026-07-20-grouped-subagent-display.md`); it owns the view's one vertical scroll
 * (ADR 0034). A pending question or permission request of the subagent renders in place, and a
 * report card goes to the report's tab.
 */
export function ActivityAgent({ run, agent, thread, currentThread }: {
  run: ApiRun
  agent: SubagentSummary
  thread: ThreadState
  currentThread: ThreadState
}) {
  const entries = useMemo(() => subagentEntries(thread.turns, currentThread.turns, agent.id), [thread.turns, currentThread.turns, agent.id])
  return <ActivityAgentView run={run} agent={agent} entries={entries} />
}

/** The agent view over its entries (`subagentEntries`). */
export function ActivityAgentView({ run, agent, entries }: { run: ApiRun; agent: SubagentSummary; entries: readonly ThreadEntry[] }) {
  const sections = useMemo(() => agentTranscriptSections(agent.id, entries), [agent.id, entries])
  const { taskTitles, recipientBackends } = useThreadTaskMetadata(run)
  const sessionOpen = hasLiveSession(run)
  const renderAsk = useCallback((ask: ThreadAsk) => <AskCard ask={ask} run={run} />, [run])
  const renderPermission = useCallback(
    (permission: ThreadPermission) => <PermissionCard permission={permission} runId={run.id} sessionOpen={sessionOpen} />,
    [run.id, sessionOpen],
  )
  return (
    <div data-slot="activity-agent" data-agent-id={agent.id} className="flex min-h-0 flex-1 flex-col">
      <ActivityBackRow
        runId={run.id}
        icon={<BotIcon aria-hidden="true" className="size-4 shrink-0 text-soft-foreground" />}
        name={agent.title}
        state={<span data-status={agent.status}>{subagentStateText(agent)}</span>}
      />
      <SessionTranscript
        runId={run.id}
        viewId={`agent:${agent.id}`}
        sections={sections}
        mode="panel"
        renderAsk={renderAsk}
        renderPermission={renderPermission}
        taskTitles={taskTitles}
        recipientBackends={recipientBackends}
        empty={
          <div data-slot="subagent-empty" className="py-2 text-[13px] text-muted-foreground">
            No attributed output — see the thread card for this agent&apos;s result.
          </div>
        }
      />
    </div>
  )
}
