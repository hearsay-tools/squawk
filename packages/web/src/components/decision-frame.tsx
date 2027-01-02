import './decision-frame.css'
import { useLayoutEffect, useRef, type KeyboardEvent, type ReactNode } from 'react'
import { useProjectScope } from '@/api/project-scope-context'
import { CodedHeading } from '@/components/coded-lines'
import { RelativeTime } from '@/components/data-primitives'
import { ArrowUpRightIcon } from '@/components/design-icons'
import { HostTag } from '@/components/host-tag'
import { Button } from '@/components/ui/button'
import { HostLink, scopeTo } from '@/lib/project-router'
import type { TowerHost } from '@/lib/tower-hosts'
import { cn } from '@/lib/utils'
import { PeekSession } from './peek-session'
import { SyncMark } from './sync-mark'

export interface DecisionFrameProps {
  runId: string
  task: string
  title: string | undefined
  kind: string
  since: string | undefined
  blocking: boolean
  position: number
  count: number
  fold?: (() => void) | undefined
  tower?: { projectId: string; code: string | undefined; focus: boolean | undefined; failed: boolean; project?: string | undefined
    /** The other host that the task is on. */
    host?: TowerHost | undefined } | undefined
}

export function DecisionTime({ since, failed, compactRow }: { since: string | undefined; failed: boolean; compactRow?: boolean }) {
  if (compactRow && !failed) return <><span className="hidden md:inline">waiting </span><RelativeTime iso={since} /></>
  return <RelativeTime iso={since} ago={failed} prefix={failed ? undefined : 'waiting '} />
}

export function DecisionDiamond({ failed }: { failed?: boolean }) {
  return <span data-slot="decision-diamond" data-tone={failed ? 'danger' : 'pending'} aria-hidden="true" className={cn('inline-block size-2 shrink-0 rotate-45 rounded-[1px] forced-colors:bg-[CanvasText]', failed ? 'bg-danger' : 'bg-pending')} />
}

/** Only an arrow on the frame itself enters the question. The answer list owns the mark. */
function enterQuestion(event: KeyboardEvent<HTMLElement>) {
  if (event.target !== event.currentTarget || (event.key !== 'ArrowDown' && event.key !== 'ArrowUp')) return
  if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || event.nativeEvent.isComposing) return
  const question = event.currentTarget.querySelector<HTMLElement>('[data-slot="ask-question"]')
  if (question && !question.dispatchEvent(new KeyboardEvent('keydown', { key: event.key, bubbles: true, cancelable: true }))) {
    event.preventDefault()
  }
}

export function DecisionFrame({ task, title, kind, since, blocking, position, count, runId, tower, fold, children }: DecisionFrameProps & { children: ReactNode }) {
  const scope = useProjectScope()
  const failed = tower?.failed ?? false
  const projectId = tower?.projectId ?? scope.projectId
  const frame = useRef<HTMLElement>(null)
  useLayoutEffect(() => {
    if (tower?.focus) frame.current?.focus({ preventScroll: true })
  }, [tower?.focus])
  return (
    <section ref={frame} data-slot="decision-frame" aria-label={title ? `${task}: ${title}` : task} tabIndex={-1} onKeyDown={enterQuestion}
      className={cn('flex min-w-0 flex-col gap-3 rounded-xl border bg-card wrap-break-word focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring',
        fold ? 'min-h-0 pt-3' : 'p-4 md:p-5',
        blocking ? 'border-pending' : 'border-border')}>
      <FrameHeader {...{ runId, failed, fold, tower, kind, since, blocking, position, count, task, title }} />
      {children}
      {fold ? null : <footer className="flex flex-wrap items-center justify-between gap-2">
        {projectId && tower?.host?.phase !== 'away' ? <PeekSession projectId={projectId} runId={runId} /> : null}
        {tower ? <Button asChild size="sm" variant="ghost" className="ms-auto"><HostLink to={scopeTo(tower.projectId, `/tasks/${encodeURIComponent(runId)}`)}>
          Open task <ArrowUpRightIcon aria-hidden="true" className="size-3.5" />
        </HostLink></Button> : null}
      </footer>}
    </section>
  )
}

/** A host that is away cannot be read, so its decision has no sync to report. */
function TowerSync({ host, projectId, runId }: { host?: TowerHost | undefined; projectId: string; runId: string }) {
  return host?.phase === 'away' ? null : <SyncMark projectId={projectId} runId={runId} />
}

function DecisionOrigin({ failed, project, host }: { failed: boolean; project?: string | undefined; host?: TowerHost | undefined }) {
  return <>
    <span className="flex min-w-0 items-baseline gap-2">
      <DecisionDiamond failed={failed} />
      {project ? <span>{project}</span> : null}
    </span>
    {host ? <HostTag label={host.label} host={host} /> : null}
  </>
}

function FrameHeader({ runId, failed, fold, tower, kind, since, blocking, position, count, task, title }: DecisionFrameProps & { failed: boolean }) {
  return (
    <header data-slot="action-header" className={cn('flex min-w-0 flex-col gap-2 wrap-anywhere', fold && 'px-4')}>
      <CodedHeading code={tower?.code} foreign={tower?.host !== undefined} className="gap-y-2" top={<div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
        <DecisionOrigin failed={failed} {...tower} />
        <span data-slot="action-header-kind" className="font-semibold">{kind}</span>
        <span className="px-1"><DecisionTime since={since} failed={failed} /></span>
        {!blocking && !failed ? <span className="rounded bg-muted px-1.5 py-0.5">Optional</span> : null}
        {tower ? <TowerSync {...tower} runId={runId} /> : null}
        {position > 0 && count > 1 ? <span className="ms-auto tabular-nums">{position} of {count}</span> : null}
        {fold ? <Button type="button" data-action="decision-fold" size="sm" variant="ghost" className={position > 0 && count > 1 ? undefined : 'ms-auto'} onClick={() => fold()}>Fold</Button> : null}
      </div>} title={fold ? null : <h2 className="text-lg leading-tight font-semibold text-foreground">{task}</h2>} />
      {!fold && title && title !== task ? <h3 className="text-sm font-medium text-foreground">{title}</h3> : null}
    </header>
  )
}
