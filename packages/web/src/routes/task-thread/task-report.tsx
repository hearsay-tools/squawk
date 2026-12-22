import { useContext, useState, type ReactNode } from 'react'
import { CheckIcon } from 'lucide-react'

import type { ApiRun } from '@open-mercato/cezar-api-client'
import type { StoredTaskReport } from '@open-mercato/cezar-api-client/contract/task-report'
import { useReportChanges } from '@/api/queries'
import { RelativeTime } from '@/components/data-primitives'
import { StatusDot } from '@/components/status-dot'
import { Button } from '@/components/ui/button'
import { useNow } from '@/lib/use-now'
import { cn } from '@/lib/utils'

import { TaskFileContext } from './file-links'
import { ReportText, reportLink } from './report-text'
import { TaskFileScope } from './task-file-scope'
import { TaskLink } from './task-link'

/**
 * The task's report on top of Overview: where the task stands in its agent's own words, and what
 * Squawk saw change since. The report is on the run, so it shows whatever the changes read answers.
 */
export function TaskReport({ run, className }: { run: ApiRun; className?: string | undefined }) {
  const { report } = run
  if (!report) return <p data-slot="task-report-empty" className={cn('text-[13px] text-muted-foreground', className)}>No report yet</p>
  const finalNote = run.status === 'done' ? run.doneAccepted?.summary : undefined
  return (
    <TaskFileScope runId={run.id}>
      <section data-slot="task-report" aria-label="Report" className={cn('min-w-0 overflow-clip rounded-xl border border-border bg-card shadow-xs', className)}>
        <ReportSummary runId={run.id} report={report} />
        <ReportLists report={report} />
        {report.evidence?.length ? <Evidence evidence={report.evidence} /> : null}
        {finalNote ? <div className={ROW}><SectionTitle>Final note</SectionTitle><Prose text={finalNote} /></div> : null}
      </section>
    </TaskFileScope>
  )
}

const ROW = 'border-t border-border px-4 py-3 @2xl:px-5'

function SectionTitle({ children }: { children: ReactNode }) {
  return <h3 className="mb-1.5 text-xs font-medium text-muted-foreground">{children}</h3>
}

/** `ReportText` is inline, so each paragraph gets its own. */
function Prose({ text }: { text: string }) {
  return (
    <div className="flex max-w-[70ch] flex-col gap-2 text-[14px] leading-relaxed [overflow-wrap:anywhere] whitespace-pre-line text-foreground">
      {text.split(/\n\s*\n/).map((paragraph, index) => <div key={index}><ReportText>{paragraph}</ReportText></div>)}
    </div>
  )
}

function ReportSummary({ runId, report }: { runId: string; report: StoredTaskReport }) {
  const now = useNow(30_000)
  return (
    <div className="flex min-w-0 flex-col gap-2.5 px-4 py-4 @2xl:px-5">
      <div className="flex min-w-0 flex-col gap-x-4 gap-y-1 @2xl:flex-row @2xl:items-baseline @2xl:justify-between">
        <h2 data-slot="task-report-headline" className="min-w-0 text-[20px] leading-7 font-semibold [overflow-wrap:anywhere] text-foreground">{report.headline}</h2>
        <RelativeTime iso={report.updatedAt} now={now} ago prefix="Reported " className="shrink-0 text-[13px] text-muted-foreground" />
      </div>
      {report.state ? <Prose text={report.state} /> : null}
      <ChangesSince runId={runId} updatedAt={report.updatedAt} />
    </div>
  )
}

const CHANGES_FOLD = 5

function ChangesSince({ runId, updatedAt }: { runId: string; updatedAt: string }) {
  const { data, isError } = useReportChanges(runId, updatedAt)
  const [open, setOpen] = useState(false)
  if (!data) return isError ? <ChangesUnread>What changed since the report is unavailable.</ChangesUnread> : null
  const { changes, partial } = data
  const shown = open ? changes : changes.slice(0, CHANGES_FOLD)
  return (
    <>
      {changes.length > 0 ? (
        <div data-slot="task-report-changes" className="flex max-w-full items-start gap-2.5 self-start rounded-lg bg-muted px-3 py-2 text-[13px] text-foreground">
          <StatusDot tone="pending" className="mt-1.5 shrink-0" />
          <div className="min-w-0 [overflow-wrap:anywhere]">
            {changes.length === 1 ? <p>Changed since: {changes[0]}</p> : (
              <>
                <p>Changed since:</p>
                <ul className="mt-0.5 flex flex-col gap-0.5">{shown.map((change, index) => <li key={index}>{change}</li>)}</ul>
              </>
            )}
            {changes.length > CHANGES_FOLD ? (
              <Button type="button" variant="ghost" size="sm" className="-ms-2 mt-1" aria-expanded={open} onClick={() => setOpen(value => !value)}>
                {open ? 'Show fewer' : `Show all ${changes.length}`}
              </Button>
            ) : null}
          </div>
        </div>
      ) : null}
      {partial || isError ? <ChangesUnread>Some changes since the report could not be read.</ChangesUnread> : null}
    </>
  )
}

function ChangesUnread({ children }: { children: ReactNode }) {
  return <p data-slot="task-report-changes-unread" className="text-[13px] text-muted-foreground">{children}</p>
}

const BULLET = <span aria-hidden className="w-3.5 shrink-0 text-center text-soft-foreground">·</span>
const DONE = <CheckIcon aria-hidden className="mt-1 size-3.5 shrink-0 text-success" />

/** The report's lists, two in a row where the board has the room. A list with no line does not render. */
function ReportLists({ report }: { report: StoredTaskReport }) {
  const { next = [], done = [], decisions = [], risks = [] } = report
  const lists = [
    { title: 'Next', mark: BULLET, items: next.map(what => ({ what, why: undefined })) },
    { title: 'Done', mark: DONE, items: done.map(what => ({ what, why: undefined })) },
    { title: 'Decisions', mark: BULLET, items: decisions },
    { title: 'Risks', mark: BULLET, items: risks.map(what => ({ what, why: undefined })) },
  ].filter(list => list.items.length > 0)
  if (lists.length === 0) return null
  return (
    <div className="overflow-hidden border-t border-border">
      <div data-slot="task-report-lists" className="-ms-px -mt-px grid @2xl:grid-cols-2">
        {lists.map(({ title, mark, items }) => (
          <div key={title} className="min-w-0 border-s border-t border-border px-4 py-3 last:odd:col-span-full @2xl:px-5">
            <SectionTitle>{title}</SectionTitle>
            <ul aria-label={title} className="flex flex-col gap-1.5">
              {items.map(({ what, why }, index) => (
                <li key={index} className="flex min-w-0 gap-2 text-[14px] leading-[22px] text-foreground">
                  {mark}
                  <div className="min-w-0 [overflow-wrap:anywhere]">
                    <ReportText>{what}</ReportText>
                    {why ? <div className="text-[13px] leading-5 text-muted-foreground"><ReportText>{why}</ReportText></div> : null}
                  </div>
                </li>
              ))}
            </ul>
          </div>
        ))}
      </div>
    </div>
  )
}

/** The report's links. One the cockpit refuses (`reportLink`) keeps its label as text. */
function Evidence({ evidence }: { evidence: NonNullable<StoredTaskReport['evidence']> }) {
  const context = useContext(TaskFileContext)
  return (
    <div className={cn(ROW, 'flex min-w-0 flex-wrap items-baseline gap-x-3 gap-y-1 text-[13px]')}>
      <h3 className="text-xs font-medium text-muted-foreground">Evidence</h3>
      <ul aria-label="Evidence" className="flex min-w-0 flex-wrap items-baseline gap-x-3 gap-y-1">
        {evidence.map(({ label, href }, index) => {
          const link = reportLink(href, context)
          return (
            <li key={index} className="min-w-0 [overflow-wrap:anywhere] touch:[&_a]:inline-flex touch:[&_a]:min-h-tap touch:[&_a]:items-center">
              {link ? <TaskLink {...link}>{label}</TaskLink> : label}
            </li>
          )
        })}
      </ul>
    </div>
  )
}
