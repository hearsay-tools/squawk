import type { ApiRun } from '@open-mercato/cezar-api-client'
import { Fragment, useId, useState, type ReactNode } from 'react'

import { usePatchRun } from '@/api/queries'
import { ArrowUpRightIcon, ChevronDownIcon, RefreshCwIcon, TriangleAlertIcon } from '@/components/design-icons'
import { useIsDesktopViewport } from '@/components/mobile-run-bar'
import { Button } from '@/components/ui/button'
import { toast } from '@/components/ui/toaster'
import { cn, isHttpUrl } from '@/lib/utils'
import { Link } from '@/lib/project-router'
import { ArchiveButton } from './archive-action'
import { runActionFlags } from './run-actions'

type CompletionAction = NonNullable<ApiRun['completionAction']>
type ArchiveBlocker = NonNullable<ApiRun['archiveBlocker']>
type RunPatch = ReturnType<typeof usePatchRun>
type RunFlags = ReturnType<typeof runActionFlags>

/** One thing the banner says: a heading, the full reason and the buttons that act on it. A
 *  pending block is progress, not a warning: the strip gives it a neutral icon. */
type Block = { key: string; heading: string; reason: string; pending?: boolean; actions: ReactNode }

/** The external-link glyph a phone button shows beside a short "Open PR" label. */
function PhoneExternal({ phone }: { phone: boolean }) {
  return phone ? <ArrowUpRightIcon aria-hidden="true" /> : null
}

/** The pending (or blocked) completion action: its status line and its Open PR / Disable
 *  auto-merge buttons. */
function completionBlock({ run, action, prUrl, patch, phone }: {
  run: ApiRun
  action: CompletionAction
  prUrl: string | undefined
  patch: RunPatch
  phone: boolean
}): Block {
  const blocked = action.phase === 'blocked'
  return {
    key: 'completion',
    heading: blocked ? 'Completion blocked' : 'Completion pending',
    reason: action.message || (blocked ? 'Completion needs attention.' : 'Checking completion actions.'),
    pending: !blocked,
    actions: (
      <>
        {prUrl && isHttpUrl(prUrl) ? <Button variant="outline" asChild><a href={prUrl} target="_blank" rel="noopener noreferrer">Open PR<PhoneExternal phone={phone} /></a></Button> : null}
        {run.autoMergePr ? <Button variant="outline" disabled={patch.isPending} onClick={() => patch.mutate({ autoMergePr: false }, {
          onError: error => toast(error.message, { tone: 'danger' }),
        })}>{patch.isPending ? 'Saving…' : 'Disable auto-merge'}</Button> : null}
      </>
    ),
  }
}

/** The blocked-archive note: why archiving was refused and how to reach what blocks it. On a
 *  phone the buttons show short labels, and each accessible name starts with its visible label
 *  (WCAG 2.5.3) and stays distinct from the completion block's "Open PR". */
function archiveBlockerBlock({ run, blocker, flags, phone }: {
  run: ApiRun
  blocker: ArchiveBlocker
  flags: RunFlags
  phone: boolean
}): Block {
  return {
    key: 'archive',
    heading: 'Archive blocked',
    reason: blocker.message,
    actions: (
      <>
        {blocker.runId ? <Button variant="outline" asChild><Link to={`/tasks/${blocker.runId}`} aria-label={phone ? 'Open task that blocks the archive' : undefined}>{phone ? 'Open task' : 'Open blocking task'}</Link></Button> : null}
        {blocker.pullRequestUrl && isHttpUrl(blocker.pullRequestUrl) ? <Button variant="outline" asChild><a href={blocker.pullRequestUrl} target="_blank" rel="noopener noreferrer" aria-label={phone ? 'Open PR that blocks the archive' : undefined}>{phone ? 'Open PR' : 'Open blocking PR'}<PhoneExternal phone={phone} /></a></Button> : null}
        {flags.archive ? <ArchiveButton run={run} compact={phone} /> : null}
      </>
    ),
  }
}

/** The polite status line: the heading and the full reason, read as one message. `hideHeading`
 *  keeps the heading for a screen reader when a visible row already shows it. */
function StatusLine({ heading, reason, className, hideHeading }: {
  heading: string
  reason: string
  className?: string
  hideHeading?: boolean
}) {
  return (
    <p role="status" aria-live="polite" aria-atomic="true" className={cn('text-sm [overflow-wrap:anywhere]', className)}>
      {hideHeading
        ? <span className="sr-only">{heading} · </span>
        : <><span className="font-medium">{heading}</span>{' · '}</>}
      {reason}
    </p>
  )
}

/** Desktop: the card of today — every block's status line and its buttons, always open. */
function CompletionCard({ blocks }: { blocks: Block[] }) {
  return (
    <section data-slot="completion-status" aria-label="Completion action" className="grid min-w-0 gap-2 rounded-lg border border-card-edge bg-card p-3 shadow-card [margin-block:0.75rem]">
      {blocks.map(block => (
        <Fragment key={block.key}>
          <StatusLine heading={block.heading} reason={block.reason} />
          <div className="flex flex-wrap gap-2">{block.actions}</div>
        </Fragment>
      ))}
    </section>
  )
}

/** Phone: a flat strip as wide as the screen (it bleeds through the header's 16 px gutter, with
 *  no radius, shadow or margin and one hairline under it): one closed row (heading, the reason
 *  on one line, a chevron). A tap opens the full reason and the buttons. The polite status lines are in the page in both states — visually
 *  hidden while closed — so a screen reader always gets the full reason; the row's own copy of
 *  the reason is hidden from it. When both kinds of block exist the row names the first and
 *  counts the rest. */
function CompletionStrip({ blocks }: { blocks: Block[] }) {
  const [open, setOpen] = useState(false)
  const panelId = useId()
  const [first] = blocks
  if (!first) return null
  const more = blocks.length - 1
  return (
    <section data-slot="completion-status" aria-label="Completion action" className="-mx-4 min-w-0 border-b border-card-edge bg-card">
      <button
        type="button"
        data-slot="completion-status-toggle"
        aria-expanded={open}
        aria-controls={panelId}
        onClick={() => setOpen(value => !value)}
        className="flex min-h-tap w-full items-center gap-2 px-4 text-start text-sm outline-hidden focus-visible:ring-[3px] focus-visible:ring-inset focus-visible:ring-ring/50"
      >
        {first.pending
          ? <RefreshCwIcon aria-hidden="true" className="size-4 shrink-0 text-muted-foreground" />
          : <TriangleAlertIcon aria-hidden="true" className="size-4 shrink-0 text-semantic-amber" />}
        <span className="shrink-0 font-medium">{first.heading}</span>
        {open ? <span className="flex-1" /> : <span aria-hidden="true" className="min-w-0 flex-1 truncate text-muted-foreground">· {first.reason}</span>}
        {more > 0 ? <><span aria-hidden="true" className="shrink-0 text-muted-foreground">+{more}</span><span className="sr-only">and {more} more</span></> : null}
        <ChevronDownIcon aria-hidden="true" className={cn('size-4 shrink-0 text-muted-foreground', open && 'rotate-180')} />
      </button>
      <div id={panelId} className={cn(open && 'grid gap-2 px-4 pb-3')}>
        {blocks.map((block, index) => (
          <Fragment key={block.key}>
            <StatusLine
              heading={block.heading}
              reason={block.reason}
              className={cn(!open && 'sr-only')}
              hideHeading={index === 0}
            />
            {open ? <div className="flex flex-wrap gap-2">{block.actions}</div> : null}
          </Fragment>
        ))}
      </div>
    </section>
  )
}

/** Completion work remains visible after Done, including after a page reload. */
export function CompletionStatus({ run }: { run: ApiRun }) {
  const patch = usePatchRun(run.id)
  const desktop = useIsDesktopViewport()
  const flags = runActionFlags(run)
  const action = run.status === 'done' ? run.completionAction : undefined
  const blocker = flags.archive ? run.archiveBlocker : undefined
  const pendingAction = action && action.phase !== 'complete' ? action : undefined
  if (!pendingAction && !blocker) return null
  const prUrl = run.pullRequestUrl ?? run.pullRequests?.find(pr => pr.url)?.url
  const phone = !desktop
  const blocks = [
    pendingAction ? completionBlock({ run, action: pendingAction, prUrl, patch, phone }) : undefined,
    blocker ? archiveBlockerBlock({ run, blocker, flags, phone }) : undefined,
  ].filter((block): block is Block => block !== undefined)
  return desktop ? <CompletionCard blocks={blocks} /> : <CompletionStrip blocks={blocks} />
}
