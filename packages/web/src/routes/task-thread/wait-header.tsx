import { useState } from 'react'
import type { ApiRun } from '@open-mercato/cezar-api-client'
import { DisclosureButton } from '@/components/ui/disclosure'
import { StatusDot } from '@/components/status-dot'
import { deriveAttention } from '@/lib/attention'
import { isHttpUrl } from '@/lib/utils'
import { headerRows, type HeaderRow } from './run-waits'

export function WaitHeader({ run }: { run: ApiRun }) {
  const [expanded, setExpanded] = useState(false)
  const [primary, ...others] = headerRows(run)
  if (!primary) return null
  const attention = deriveAttention(run)
  const toggle = others.length || primary.details.length ? () => setExpanded(value => !value) : undefined
  return (
    <section aria-label="Agent waits" data-slot="wait-header" className="max-h-[30dvh] overflow-y-auto text-sm">
      <div className="flex items-baseline gap-2">
        <StatusDot tone={attention.tone} shape={attention.shape} pulse={attention.pulse} />
        <div className="min-w-0 flex-1">
          <Line key={primary.id} row={primary} expanded={expanded} toggle={toggle} more={others.length} />
          {/* Keep pending actions and errors mounted while the list is collapsed. */}
          <div hidden={!expanded}>
            {others.map(row => <Line key={row.id} row={row} expanded={expanded} />)}
          </div>
        </div>
      </div>
    </section>
  )
}

function Line({ row, expanded, toggle, more }: {
  row: HeaderRow; expanded: boolean; toggle?: (() => void) | undefined; more?: number
}) {
  const { label, link } = row
  const summary = <span data-slot="wait-label" className="font-medium [overflow-wrap:anywhere]">{label}</span>
  return (
    <div className="flex flex-wrap items-center gap-x-2">
      <div role="status" aria-live="polite" aria-atomic="true" className="min-w-0 flex-1">
        {toggle ? (
          <DisclosureButton data-action="wait-details" onClick={toggle} open={expanded}
            className="flex max-w-full min-h-tap items-center gap-1 rounded-sm text-left focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring">
            {summary}
            {more ? <span className="text-xs text-muted-foreground">+{more} more</span> : null}
          </DisclosureButton>
        ) : summary}
      </div>
      {link && (isHttpUrl(link.url)
        ? <a href={link.url} target="_blank" rel="noopener noreferrer" className="inline-flex min-h-tap items-center text-xs underline underline-offset-2">{link.label}</a>
        : <span>{link.label}</span>)}
      {row.actions}
      {expanded && row.details.map(detail => <p key={detail} data-slot="wait-detail" className="basis-full pb-1 text-xs text-muted-foreground [overflow-wrap:anywhere]">{detail}</p>)}
    </div>
  )
}
