import * as React from 'react'
import type { ApiRun } from '@open-mercato/cezar-api-client'
import { observedResult } from '@open-mercato/cezar-api-client/contract/run-predicates'
import { toRunSummary } from '@open-mercato/cezar-api-client/contract/runs'
import { useProjectRun } from '@/api/queries'
import { RelativeTime } from '@/components/data-primitives'
import { ArchiveIcon } from '@/components/design-icons'
import { TaskRowLink } from '@/components/task-row-link'
import { Button } from '@/components/ui/button'
import { Textarea } from '@/components/ui/textarea'
import { toast } from '@/components/ui/toaster'
import { useBareKeys } from '@/lib/bare-keys'
import { useDecisionDraft } from '@/lib/decision-drafts'
import { DecisionWrite, useDecisionBusy } from '@/lib/decision-write'
import { placeOf, useRefuseNote } from '@/lib/refused-notes'
import { cn } from '@/lib/utils'
import { useUnsentDraft } from '@/lib/version-reload'
import { Markdown } from '@/routes/task-thread/markdown'
import { ContinueForm } from './continue-form'
import { failedStepName, hostIsOffline, resultPlace, type Result } from './hangar-model'
import { FrameFacts, ResultGlyph } from './result-facts'
import { useResultWrites } from './use-result-writes'

export interface ResultFrameProps {
  row: Result
  now: number
  showCost: boolean
  /** The list no longer has this result. */
  gone: boolean
  /** The project of the result could not be read, so nobody knows whether it is unread. */
  unreadable: boolean
  /** Mark all read took it, so the user knows why it is gone. */
  marked: boolean
  /** Another unread result is in view. */
  hasNext: boolean
  /** The server accepted an action, or the user goes on from a result that is gone. */
  onSettled: () => void
  /** The list must be read again. */
  onChanged: () => Promise<void>
  setDetailStale: (shown: boolean) => void
}

/** What a finished task left behind: its report, else its closing summary. */
function finishedText(run: ApiRun): string | undefined {
  const { report } = run
  if (report) return [report.headline, report.state].filter(Boolean).join('\n\n')
  return run.doneAccepted?.summary
}

function ResultText({ row, run }: { row: Result; run: ApiRun | undefined }) {
  if (row.run.status === 'failed') {
    const error = (run ?? row.run).error?.trim()
    return error ? <pre data-slot="result-error" className="max-h-80 overflow-y-auto font-mono text-xs whitespace-pre-wrap wrap-anywhere text-foreground">{error}</pre> : <p>No summary.</p>
  }
  const text = run ? finishedText(run) : row.run.reportHeadline
  if (text) return <div data-slot="result-summary"><Markdown document breaks>{text}</Markdown></div>
  return run ? <p>No summary.</p> : null
}

function GoneResult({ note, error, acted, unreadable, marked, hasNext, onNext, setDetailStale }: {
  note: string
  error: string | undefined
  /** The user acted on this result here, so the control that had the focus can be gone. */
  acted: boolean
  unreadable: boolean
  marked: boolean
  hasNext: boolean
  onNext: () => void
  setDetailStale: (shown: boolean) => void
}) {
  // The draft store lets go of the note when this frame goes away.
  useUnsentDraft(note !== '')
  React.useLayoutEffect(() => {
    setDetailStale(true)
    return () => setDetailStale(false)
  }, [setDetailStale])
  const nothingToSay = note === '' && error === undefined && (marked || !hasNext)
  const goOn = React.useEffectEvent(onNext)
  React.useLayoutEffect(() => {
    if (nothingToSay) goOn()
  }, [nothingToSay])
  const root = React.useRef<HTMLDivElement>(null)
  React.useLayoutEffect(() => {
    if (acted && document.activeElement === document.body) root.current?.closest<HTMLElement>('[data-slot="hangar-focus"]')?.focus({ preventScroll: true })
  }, [acted])
  return <div ref={root} role="status" data-slot="result-gone" className="mt-3 flex flex-col items-start gap-2 text-sm">
    <p>{unreadable ? 'The project of this result could not be read.' : 'This result is no longer unread.'}</p>
    {error ? <p role="alert" className="text-xs text-semantic-red">{error}</p> : null}
    {note ? <>
      <p>Your note was not sent. It stays here until you go on, and Squawk does not reload this page for an update before that.</p>
      <Textarea aria-label="Unsent note" readOnly rows={2} value={note} className="bg-background text-base md:text-[13px]" />
    </> : null}
    <Button size="sm" variant="outline" onClick={onNext}>{hasNext ? 'Next' : 'Close'}</Button>
  </div>
}

function ResultActions({ row, offline, writes }: { row: Result; offline: boolean; writes: ReturnType<typeof useResultWrites> }) {
  useBareKeys({ 'archive-result': offline ? undefined : writes.archive }, 'hangar')
  return <div data-slot="result-actions" className="mt-3 flex flex-wrap gap-2">
    {offline
      ? <Button size="sm" variant="outline" disabled>Open task</Button>
      : <Button size="sm" variant="outline" asChild><TaskRowLink scoped fullPage={row.fullPageNav} to={row.href}>Open task</TaskRowLink></Button>}
    <Button size="sm" variant="outline" disabled={offline} onClick={writes.markRead}>Mark read</Button>
    <Button size="sm" variant="outline" disabled={offline} onClick={writes.archive}><ArchiveIcon aria-hidden="true" className="size-3.5" />Archive</Button>
  </div>
}

/** The detail of the open result, asked for once when it opens. `run` is the finish that the user
 *  sees; `expired` says that the task is past it, which the list may not know yet. */
function useResultDetail({ address, runId, version }: Result, enabled: boolean) {
  const detail = useProjectRun(address.projectId, runId, enabled, { staleTime: 0, refetchOnMount: 'always', hostId: address.hostId })
  const run = detail.isFetchedAfterMount && detail.data?.id === runId ? detail.data : undefined
  const expired = run !== undefined && (observedResult(run) !== version || resultPlace(toRunSummary(run)) !== 'unread')
  return { run, expired, failed: detail.isError && run === undefined, reload: () => void detail.refetch() }
}

/** The usual height of the loaded form, so the list under the frame stays in place while the details
 *  load, also when the task has no form. The text above keeps one line for the same reason. */
const formHeight = (failed: boolean) => failed ? 'min-h-[90px] md:min-h-[62px]' : 'min-h-[68px] md:min-h-[62px]'

function FrameBody(props: ResultFrameProps) {
  const { row, onSettled, showCost } = props
  const { address, runId, version, title } = row
  const busy = useDecisionBusy()
  const offline = hostIsOffline(row)
  const store = useDecisionDraft(address.projectId, runId, 'result', version, address.hostId)
  // The note stays in the store for as long as this frame shows it, also when a read says that the
  // result is no longer unread.
  React.useLayoutEffect(store.hold, [store.hold])
  const [refusal, setRefusal] = React.useState<string>()
  const { run, expired, failed, reload } = useResultDetail(row, !props.gone && !offline)
  const [acted, setActed] = React.useState(false)
  const onChanged = () => {
    setActed(true)
    return props.onChanged()
  }
  const refuse = useRefuseNote()
  const keep = (reason: string, text: string) => {
    if (text.trim() !== '') refuse({ identity: row.identity, place: placeOf([row.hostLabel, row.projectName ?? address.projectId, row.run.squawkCode]), reason, text }, null)
  }
  const stands = React.useRef(false)
  // A refusal that this frame has not shown as gone yet.
  const unsettled = React.useRef<string>(undefined)
  const isGone = props.gone || expired
  React.useLayoutEffect(() => {
    if (isGone) unsettled.current = undefined
  })
  const leave = React.useEffectEvent(() => {
    if (unsettled.current !== undefined) keep(unsettled.current, store.draft.text)
  })
  React.useLayoutEffect(() => {
    stands.current = true
    return () => {
      stands.current = false
      leave()
    }
  }, [])
  // The frame of a gone result keeps the text itself. When the user goes on before that frame
  // shows, for example with J, the notice keeps it.
  const onStale = (reason: string) => {
    if (stands.current) unsettled.current = reason
    else keep(reason, store.draft.text)
  }
  const writes = useResultWrites({ row, holdNote: store.hold, takeNote: store.take, onAccepted: onSettled, onChanged, onStale })
  if (isGone) {
    if (busy) return null
    return <GoneResult note={store.draft.text} error={refusal} acted={acted} unreadable={props.unreadable} marked={props.marked} hasNext={props.hasNext}
      onNext={onSettled} setDetailStale={props.setDetailStale} />
  }
  const sent = () => {
    store.clear()
    toast(row.run.status === 'failed' ? `Retry started: ${title}` : `Message sent: ${title}`)
    onSettled()
    void onChanged()
  }
  // The task can be past this result, so the list is read again, as after the other actions.
  const refused = (reason: string, stale: boolean) => {
    setRefusal(reason)
    if (stale) onStale(reason)
    void onChanged()
  }
  return <>
    <div className="mt-3 min-h-5 text-sm"><ResultText row={row} run={run} /></div>
    <FrameFacts row={row} showCost={showCost} />
    <div className={cn('mt-3', !offline && formHeight(row.run.status === 'failed'))}>
      {offline ? <p className="mb-2 text-xs text-muted-foreground">{row.hostLabel ?? 'The host of this task'} is offline. You can act on this result when it is connected.</p> : null}
      {run ? <ContinueForm run={run} address={address} draft={store} action={row.run.status === 'failed' ? 'Retry' : 'Send'} offline={offline}
        onText={() => setRefusal(undefined)} onSend={store.hold} onSent={sent} onRefused={refused} />
        : failed ? <p role="alert" className="flex flex-wrap items-center gap-2 text-xs">Could not load task details. <Button size="sm" variant="outline" onClick={reload}>Reload details</Button></p>
        : offline ? null : <p role="status" className="text-xs text-muted-foreground">Loading task details…</p>}
    </div>
    <ResultActions row={row} offline={offline} writes={writes} />
  </>
}

function StateWords({ row }: { row: Result }) {
  // The header reads only what the frame already asked for.
  const { data } = useProjectRun(row.address.projectId, row.runId, false, { hostId: row.address.hostId })
  if (row.run.status !== 'failed') return 'Finished'
  const step = data && observedResult(data) === row.version ? failedStepName(data) : undefined
  return step ? `Failed in ${step}` : 'Failed'
}

/** The open result: what happened, its facts, and what to do with it. */
export function ResultFrame(props: ResultFrameProps) {
  const { row, now } = props
  const failed = row.run.status === 'failed'
  return <div data-slot="hangar-result-frame" data-run-id={row.runId}
    className={cn('min-w-0 rounded-xl border bg-card p-4 md:p-5', failed ? 'border-danger/50' : 'border-border')}>
    <div className="flex items-center justify-between gap-3 text-xs text-muted-foreground">
      <span className={cn('flex min-w-0 items-center gap-1.5 font-semibold', failed ? 'text-signal-word-red' : 'text-foreground')}>
        <ResultGlyph failed={failed} /><span className="min-w-0 truncate"><StateWords row={row} /></span>
      </span>
      <RelativeTime iso={row.run.finishedAt ?? row.run.createdAt} now={now} ago className="shrink-0" />
    </div>
    <h2 className="mt-1.5 text-lg leading-tight font-semibold wrap-anywhere">{row.title}</h2>
    <DecisionWrite identity={['result', ...row.identity]} title={row.title}><FrameBody {...props} /></DecisionWrite>
  </div>
}
