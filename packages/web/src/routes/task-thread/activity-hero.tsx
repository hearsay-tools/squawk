import type { ReactNode } from 'react'
import { CircleCheckIcon, CircleXIcon, FileDiffIcon, LayersIcon } from '@/components/design-icons'
import { ChartColumnIcon, CircleDollarSignIcon } from 'lucide-react'

import type { ApiRun, StepState } from '@open-mercato/cezar-api-client'
import { useCockpitTaskItems } from '@/api/queries'
import { DiffStat } from '@/components/data-primitives'
import { StatusDot, type StatusDotTone } from '@/components/status-dot'
import { Link } from '@/lib/project-router'
import { workflowLabel } from '@/lib/tasks-table'
import { useNow } from '@/lib/use-now'
import { cn } from '@/lib/utils'
import { clockOf, fullTimeOf, span } from '@/routes/activity/activity-format'

import { TaskLines, WorkflowGlyph, activeWorkflowStep, statusTone, type SessionActivity } from './run-activity-dock'
import { WorkerWaitDetails, hasWorkerWaitDetails } from './run-relationships'
import { ActivityWaits } from './activity-waits'
import { stepGlyph, workflowStages, type StepGlyph, type WorkflowStage } from './step-rail'

import './activity-board.css'

/** The halo takes the dot's colour through `currentColor`. */
const HALO_INK: Record<StatusDotTone, string> = {
  success: 'text-success',
  pending: 'text-pending-strong',
  danger: 'text-danger',
  accent: 'text-accent-icon',
  info: 'text-info',
  running: 'text-status-running',
  neutral: 'text-soft-foreground',
}

/** A track as wide as its steps can be read: more steps than this list downward at every width. */
const TRACK_MAX_STEPS = 6

/**
 * The Activity tab's status card: what the task does now. The status with its dot, the step and
 * the next check, the elapsed time, the open wait or the failed step's error, the workflow as a
 * track, and the run's numbers as tiles. Every value comes from `useSessionActivity`, the source
 * of the header control and the popover, so the three never disagree.
 */
export function ActivityHero({ run, activity, className }: { run: ApiRun; activity: SessionActivity; className?: string | undefined }) {
  const now = useNow(30_000)
  const items = useCockpitTaskItems(run.id)
  const { line } = activity
  const active = activeWorkflowStep(run)
  // The step that failed now. A Continue adds a step and the earlier failed steps keep their errors,
  // so the first error in the list can be an old one.
  const failedStep = run.status === 'failed' ? (active?.step.error ? active.step : [...(active?.steps ?? [])].reverse().find(step => step.error)) : undefined
  const workerWait = hasWorkerWaitDetails(run)
  // A Continue is a turn of the step it continues, so the card counts workflow steps and turns.
  const stages = workflowStages(active?.steps ?? [])
  const stageIndex = active ? stages.findIndex(stage => stage.turns.includes(active.step)) : -1
  // A finished run has no current step; the Workflow tile counts its steps.
  const stage = run.status === 'done' ? undefined : stages[stageIndex]
  return (
    <section
      data-slot="run-activity-status-row"
      aria-label="Status"
      className={cn('min-w-0 overflow-clip rounded-xl border border-border bg-card shadow-xs', className)}
    >
      <div className="flex min-w-0 flex-col gap-3.5 px-4 pt-4 pb-4 @2xl:px-5">
        <div className="flex min-w-0 flex-wrap items-start gap-x-3.5 gap-y-1">
          <StatusHalo activity={activity} />
          <div className="min-w-0 flex-[1_1_14rem]">
            <p data-slot="run-activity-status" className={cn('text-[20px] leading-7 font-semibold break-words', statusTone(activity))}>{activity.statusText}</p>
            {activity.line.reason && <p className="text-sm text-muted-foreground">{activity.line.reason}</p>}
            <p className="text-[13px] text-muted-foreground">
              {stage ? <span data-slot="run-activity-step">{stepSentence(stages, stageIndex)}</span> : null}
              {stage && line.nextCheck ? ' · ' : null}
              {line.nextCheck ? <span data-slot="run-activity-next-check">Next check <time dateTime={line.nextCheck.at}>{line.nextCheck.text}</time></span> : null}
            </p>
          </div>
          <Elapsed run={run} now={now} />
        </div>
        <ActivityWaits
          run={run}
          lead={failedStep ? (
            <p data-slot="activity-step-error" className="flex min-w-0 items-start gap-2 [overflow-wrap:anywhere]">
              <CircleXIcon aria-hidden className="mt-0.5 size-3.5 shrink-0 text-danger" />
              <span className="line-clamp-4 min-w-0" title={failedStep.error}><span className="font-medium text-foreground">{failedStep.name}:</span> {failedStep.error}</span>
            </p>
          ) : undefined}
        >
          {workerWait ? <WorkerWaitDetails run={run} /> : null}
        </ActivityWaits>
        {stages.length > 1 ? <WorkflowTrack stages={stages} runStatus={run.status} now={now} /> : null}
        <TaskLines lines={items.data?.lines} />
      </div>
      <HeroTiles run={run} activity={activity} stages={stages} />
    </section>
  )
}

/** The status glyph at the card's size: the same `StatusDot` (or the green check of a complete
 *  run) inside a soft disc of its own colour. A dot that pulses also sends out a ring. */
function StatusHalo({ activity }: { activity: SessionActivity }) {
  const { tone, shape, pulse } = activity.line.attention
  return (
    <span
      aria-hidden
      data-slot="activity-status-halo"
      data-live={pulse ? 'true' : undefined}
      className={cn('relative mt-0.5 grid size-7 shrink-0 place-items-center', activity.allComplete ? HALO_INK.success : HALO_INK[tone])}
    >
      <span className="absolute inset-[3px] rounded-full bg-current opacity-[0.14]" />
      {pulse ? <span className="absolute inset-[3px] rounded-full border-[1.5px] border-current opacity-0 motion-safe:animate-[activity-halo_2.4s_ease-out_infinite]" /> : null}
      {activity.allComplete
        ? <CircleCheckIcon className="relative size-5" />
        : <StatusDot tone={tone} shape={shape} pulse={pulse} className="relative size-2.5" />}
    </span>
  )
}

/** Wall time since the task started, and when it started or ended. Nothing before the first start. */
function Elapsed({ run, now }: { run: ApiRun; now: number }) {
  const start = run.startedAt ? Date.parse(run.startedAt) : Number.NaN
  if (Number.isNaN(start)) return null
  const end = run.finishedAt ? Date.parse(run.finishedAt) : Number.NaN
  const ended = !Number.isNaN(end)
  const at = ended ? run.finishedAt! : run.startedAt!
  return (
    <p data-slot="activity-elapsed" className="shrink-0 text-[13px] whitespace-nowrap text-muted-foreground tabular-nums @2xl:text-end">
      <span className="font-semibold text-foreground @2xl:block @2xl:text-[20px] @2xl:leading-7" title="Time since the task started">{span((ended ? end : now) - start)}</span>
      {' '}{ended ? 'Ended' : 'Started'} <time dateTime={at} title={fullTimeOf(at)}>{clockOf(at)}</time>
    </p>
  )
}

/** `Step 2 of 4 · Implement · turn 3`. A workflow of one step has no position to name; a step that
 *  ran once has no turn to count. */
function stepSentence(stages: WorkflowStage[], index: number): string {
  const { step, turns } = stages[index]!
  return [
    ...(stages.length > 1 ? [`Step ${index + 1} of ${stages.length}`] : []),
    step.name,
    ...(turns.length > 1 ? [`turn ${turns.length}`] : []),
  ].join(' · ')
}

/**
 * The workflow as a track: each step's glyph in the `StepRail` state language, joined by a line
 * that is solid behind a finished step and marches into the running one. In a card narrower than
 * `42rem`, or with more than `TRACK_MAX_STEPS` steps, the steps list downward. A workflow of one
 * step draws no track: the status line already names the step. A Continue is a turn of its step,
 * never a step of the track.
 */
function WorkflowTrack({ stages, runStatus, now }: { stages: WorkflowStage[]; runStatus: ApiRun['status']; now: number }) {
  const wide = stages.length <= TRACK_MAX_STEPS
  const glyphs = stages.map(stage => stepGlyph(stage.step.status, runStatus))
  return (
    <ol data-slot="step-rail" data-layout={wide ? 'track' : 'list'} aria-label="Workflow steps" className={cn('flex min-w-0 flex-col gap-1.5', wide && '@2xl:flex-row @2xl:gap-0')}>
      {stages.map(({ step, turns }, index) => {
        const next = glyphs[index + 1]
        return (
          <li
            key={step.id}
            data-slot="step-row"
            data-visual={glyphs[index]}
            className={cn('flex min-w-0 items-center gap-2', wide && '@2xl:flex-[1_1_0] @2xl:flex-col @2xl:items-stretch @2xl:gap-1.5 @2xl:last:flex-[0_1_auto]')}
          >
            <span className="flex shrink-0 items-center gap-2">
              <WorkflowGlyph step={step} runStatus={runStatus} />
              {next && wide ? <TrackLine from={glyphs[index]!} to={next} /> : null}
            </span>
            <span className={cn('flex min-w-0 flex-1 items-baseline gap-x-2', wide && '@2xl:flex-col @2xl:gap-0 @2xl:pe-3.5')}>
              <span
                data-slot="step-name"
                title={step.name}
                className={cn('min-w-0 truncate text-[13px] font-medium', glyphs[index] === 'pending' ? 'text-muted-foreground' : 'text-foreground')}
              >
                {step.name}
              </span>
              <span data-slot="step-meta" className="min-w-0 shrink-0 truncate text-xs text-soft-foreground tabular-nums">{stepMeta(turns, glyphs[index]!, now)}</span>
            </span>
          </li>
        )
      })}
    </ol>
  )
}

/** `agent · 41m · ×2 · 3 turns`: the step's kind, how long its turns ran (or have run), its
 *  iterations and its turns. */
function stepMeta(turns: StepState[], glyph: StepGlyph, now: number): string {
  const step = turns[0]!
  const ran = turns.reduce((total, turn) => {
    const start = turn.startedAt ? Date.parse(turn.startedAt) : Number.NaN
    const end = turn.finishedAt ? Date.parse(turn.finishedAt) : glyph === 'active' && turn === turns.at(-1) ? now : Number.NaN
    return Number.isNaN(start) || Number.isNaN(end) ? total : total + (end - start)
  }, 0)
  return [
    step.pluginKind ?? step.kind,
    ...(ran > 0 ? [span(ran)] : []),
    ...(step.iterations > 1 ? [`×${step.iterations}`] : []),
    ...(turns.length > 1 ? [`${turns.length} turns`] : []),
  ].join(' · ')
}

/** The line from one step to the next. Drawn only in the track layout. */
function TrackLine({ from, to }: { from: StepGlyph; to: StepGlyph }) {
  const state = from !== 'done' || to === 'pending' ? 'ahead' : to === 'active' ? 'entering' : 'behind'
  return (
    <svg aria-hidden data-slot="activity-track-line" data-state={state} className="hidden h-0.5 min-w-4 flex-1 @2xl:block">
      <line
        x1="0" y1="1" x2="100%" y2="1" strokeWidth="2" strokeLinecap="round"
        {...(state === 'entering' ? { strokeDasharray: '6 5' } : {})}
        className={cn(
          state === 'ahead' && 'stroke-border',
          state === 'behind' && 'stroke-success',
          // stroke-pending, not text-*: amber is a dot, spinner and line colour only.
          state === 'entering' && 'stroke-pending motion-safe:animate-[activity-track-march_0.9s_linear_infinite] [html.light_&]:stroke-pending-strong',
        )}
      />
    </svg>
  )
}

/** The run's numbers. A tile with no value does not render, so a server that hides cost or tokens
 *  leaves no empty cell; the tiles that remain share the row. */
function HeroTiles({ run, activity, stages }: { run: ApiRun; activity: SessionActivity; stages: WorkflowStage[] }) {
  const name = workflowLabel(run)
  // The track's steps, so the count agrees with its glyphs. One step has turns to count instead.
  const done = stages.filter(stage => stage.step.status === 'done').length
  const turns = stages[0]?.turns.length ?? 0
  const progress = stages.length > 1 ? `${done} of ${stages.length} steps done` : turns > 1 ? `${turns} turns` : undefined
  const stat = run.diffStat
  return (
    <div className="overflow-hidden border-t border-border">
      <div data-slot="activity-tiles" className="-ms-px -mt-px flex flex-wrap">
        {name ? (
          <Tile icon={<LayersIcon aria-hidden className="size-3.5" />} label="Workflow" note={progress}>{name}</Tile>
        ) : null}
        {activity.cost ? (
          <Tile icon={<CircleDollarSignIcon aria-hidden className="size-3.5" />} label="Cost"><span data-slot="run-activity-cost" className="tabular-nums">{activity.cost}</span></Tile>
        ) : null}
        {activity.tokens ? (
          <Tile icon={<ChartColumnIcon aria-hidden className="size-3.5" />} label="Tokens"><span className="text-[15px]">{activity.tokens}</span></Tile>
        ) : null}
        {stat && stat.files > 0 ? (
          <Tile
            icon={<FileDiffIcon aria-hidden className="size-3.5" />}
            label="Changes"
            note={`${stat.files} ${stat.files === 1 ? 'file' : 'files'}`}
            to={`/tasks/${run.id}/changes`}
          >
            <DiffStat stat={stat} className="text-[18px]" />
          </Tile>
        ) : null}
      </div>
    </div>
  )
}

function Tile({ icon, label, note, to, children }: { icon: ReactNode; label: string; note?: string | undefined; to?: string; children: ReactNode }) {
  const body = (
    <>
      <p className="flex items-center gap-1.5 text-xs text-muted-foreground"><span className="text-soft-foreground">{icon}</span>{label}</p>
      <p className="min-w-0 truncate text-[18px] leading-7 font-semibold text-foreground">{children}</p>
      {note ? <p className="truncate text-xs text-soft-foreground tabular-nums">{note}</p> : null}
    </>
  )
  const box = 'min-w-0 flex-[1_1_10rem] border-s border-t border-border px-4 py-2.5 @2xl:px-5'
  return to ? (
    <Link to={to} data-slot="activity-tile" className={cn(box, 'block hover:bg-muted/40 focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-ring')}>{body}</Link>
  ) : (
    <div data-slot="activity-tile" className={box}>{body}</div>
  )
}
