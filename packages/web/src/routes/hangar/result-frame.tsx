import * as React from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { Link } from 'react-router'
import { ArchiveIcon, CheckIcon, ExternalLinkIcon } from 'lucide-react'
import { archiveRun, formatApiError, setRunRead } from '@/api/client'
import { useProjectRun } from '@/api/queries'
import { runAddress } from '@/api/run-address'
import { hostsRunsIndexSync } from '@/api/runs-index-sync'
import { useRunCacheWriter } from '@/api/use-run-cache-writer'
import { RelativeTime } from '@/components/data-primitives'
import { Button } from '@/components/ui/button'
import { Textarea } from '@/components/ui/textarea'
import { UnreadMark } from '@/components/unread-mark'
import { useBareKeys } from '@/lib/bare-keys'
import { useDecisionDraft } from '@/lib/decision-drafts'
import { useDecisionBusy, useStartDecisionWrite } from '@/lib/decision-write'
import { isUnread } from '@/lib/read-state'
import { Markdown } from '@/routes/task-thread/markdown'
import { Failure } from './failure'
import type { Result } from './unread-results'

interface FrameProps {
  row: Result
  now: number
  stale: boolean
  resolve: () => void
  setDetailStale: (shown: boolean) => void
}

function useResultWrite(row: Result, resolve: () => void) {
  const client = useQueryClient()
  const writer = useRunCacheWriter()
  const start = useStartDecisionWrite()
  const address = runAddress(row.runId, row)
  const write = async (archive: boolean) => {
    const release = start()
    if (!release) return
    try {
      if (archive) await archiveRun(address, true)
      else await setRunRead(address, true)
      resolve()
      release()
      writer.invalidateAfter('indexed', address)
      if (address.hostId) void hostsRunsIndexSync(client).reconcileHosts([address.hostId])
    } catch (error) {
      release(formatApiError(error), true)
    }
  }
  return write
}

function ResultActions({ row, resolve }: Pick<FrameProps, 'row' | 'resolve'>) {
  const write = useResultWrite(row, resolve)
  const archive = () => void write(true)
  useBareKeys({ 'archive-result': archive }, 'hangar')
  return <div className="mt-4 flex flex-wrap gap-2">
    <Button size="sm" variant="outline" asChild><Link reloadDocument={!!row.fullPageNav} to={row.href}><ExternalLinkIcon aria-hidden="true" />Open task</Link></Button>
    <Button size="sm" variant="outline" onClick={() => void write(false)}><CheckIcon aria-hidden="true" />Mark read</Button>
    <Button size="sm" variant="outline" onClick={archive}><ArchiveIcon aria-hidden="true" />Archive</Button>
  </div>
}

function StaleResult({ text, resolve, setDetailStale }: Pick<FrameProps, 'resolve' | 'setDetailStale'> & { text: string }) {
  React.useLayoutEffect(() => {
    setDetailStale(true)
    return () => setDetailStale(false)
  }, [setDetailStale])
  return <div role="status" className="space-y-2">
    <p>This result changed in another window.</p>
    {text ? <><p>Your note was not sent. It stays here until you go on.</p>
      <Textarea aria-label="Unsent note" readOnly value={text} /></> : null}
    <Button size="sm" variant="outline" onClick={resolve}>Next</Button>
  </div>
}

export function ResultFrame({ row, now, stale, resolve, setDetailStale }: FrameProps) {
  const busy = useDecisionBusy()
  const { projectId, runId, hostId, version } = row
  const { draft, clear } = useDecisionDraft(projectId, runId, 'result', version, hostId)
  // Keep the text independently of a successful read that may retire its draft before the list updates.
  const [note, setNote] = React.useState(draft.text)
  const detail = useProjectRun(projectId, runId, !stale, { staleTime: 0, refetchOnMount: 'always', hostId })
  const run = detail.isFetchedAfterMount ? detail.data : undefined
  const expired = run && run.id === runId && (run.finishedAt !== version || !isUnread(run))
  const done = () => { clear(); resolve() }
  if (stale || expired) {
    if (busy) return null
    return <StaleResult text={note} resolve={resolve} setDetailStale={setDetailStale} />
  }
  const summary = run?.report?.state ?? row.run.reportHeadline
  return <div data-slot="hangar-result-frame" data-run-id={runId} className="rounded-xl border border-border bg-card p-4">
    <div className="mb-3 flex items-center justify-between gap-3 text-xs uppercase"><span className={row.run.status === 'failed' ? 'text-semantic-red' : 'text-semantic-green'}>
      {row.run.status === 'failed' ? 'Failed result' : 'Finished result'}</span><RelativeTime iso={version} now={now} ago /></div>
    <div className="flex items-center gap-2"><h2 className="text-xl font-semibold">{row.title}</h2><UnreadMark /></div>
    <div className="mt-3">
      {detail.isError ? <p role="alert">Could not load task details. <Button variant="outline" onClick={() => void detail.refetch()}>Reload details</Button></p>
        : !run ? <p role="status">Loading task details…</p>
        : run.status === 'failed' ? <Failure record={{ projectId, runId, blockingReason: '', hostId }} run={run} version={version} onResolved={done} onNote={setNote} />
        : summary ? <div data-slot="result-summary"><Markdown document breaks>{summary}</Markdown></div> : <p>No summary.</p>}
    </div>
    <ResultActions row={row} resolve={done} />
  </div>
}
