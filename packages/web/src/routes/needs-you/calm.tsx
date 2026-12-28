import { ArrowLeftIcon } from 'lucide-react'
import { Link } from 'react-router'
import type { RunSummary } from '@open-mercato/cezar-api-client'
import { StatusDot } from '@/components/status-dot'
import { nextCheckLabel } from '@/lib/run-row-meta'
import { TimeLeft, type useFlight } from './flight'
import { returnTask } from '@/lib/last-thread'
import { scopeTo } from '@/lib/project-router'
import { deriveAttention } from '@/lib/attention'
import { canonicalRungLabel } from '@/lib/status-semantics'
import { useTowerTitle } from './tower-titles'
import type { RadarTask } from './tower-scope'

export type Project = { id: string; name: string; runs: readonly RunSummary[] }

function thread({ projectId, run }: RadarTask) {
  return scopeTo(projectId, `/tasks/${encodeURIComponent(run.id)}`)
}

function waitWord({ run, stateWord }: RadarTask) {
  if (run.waitingOn?.kind !== 'timer') return stateWord
  const { rung, label } = deriveAttention(run)
  return nextCheckLabel(canonicalRungLabel(rung, label, run.autoResumeReason))
}

function Holding({ first }: { first: RadarTask[] }) {
  const runTitle = useTowerTitle()
  if (!first.length) return null
  return <section>
    <h2 className="text-sm font-semibold">Holding now</h2>
    <ul className="divide-y divide-border" aria-label="Holding now">
      {first.map(task => <li key={`${task.projectId}:${task.run.id}`}>
        <Link to={thread(task)} className="flex items-center gap-3 rounded-sm py-3 text-sm pointer-hover:text-accent-text">
          <span className="min-w-0 flex-1">
            <span className="block truncate">{runTitle(task.run)}</span>
            <span className="block truncate text-xs text-muted-foreground">{waitWord(task)}</span>
          </span>
          <span className="text-xs tabular-nums text-muted-foreground">{task.run.waitingOn?.kind === 'timer' ? <TimeLeft at={Date.parse(task.run.waitingOn.at)} /> : null}</span>
        </Link>
      </li>)}
    </ul>
  </section>
}

export function Calm({ projects, answered, flight }: {
  projects: Project[]; answered: Parameters<typeof returnTask>[1]; flight: ReturnType<typeof useFlight>
}) {
  const runTitle = useTowerTitle()
  const back = returnTask(projects, answered)
  const state = back && deriveAttention(back.run)
  return <div className="flex flex-col gap-5">
    {back && state ? <Link to={thread(back)} className="flex items-center gap-3 rounded-xl border border-border bg-card p-4 text-sm pointer-hover:border-accent-strong/50">
      <ArrowLeftIcon aria-hidden className="size-4 shrink-0" />
      <span className="min-w-0">
        <span className="block truncate font-semibold">Back to {runTitle(back.run)}</span>
        <span className="flex items-center gap-1.5 text-xs text-muted-foreground">
          <StatusDot tone={state.tone} shape={state.shape} />{state.label}
        </span>
      </span>
    </Link> : null}
    <Holding first={flight.first} />
  </div>
}
