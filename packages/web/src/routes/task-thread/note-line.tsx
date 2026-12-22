import { cockpitIcon } from '@/components/nav-items'

import { Disclosure, DisclosureContent, DisclosureTrigger } from '@/components/ui/disclosure'
import { cn } from '@/lib/utils'

import { Markdown } from './markdown'
import type { ThreadFailureDetail, ThreadNote } from './thread-state'

const FAILURE_DETAIL_LABELS: Record<ThreadFailureDetail['source'], string> = {
  assistant: 'Agent message',
  error: 'Runner error',
  'session.error': 'Session error',
  'step-end': 'Step status',
  lifecycle: 'Run status',
}

/** A dim (lifecycle/note) or danger (error) transcript line. */
export function NoteLine({ note }: { note: ThreadNote }) {
  if (note.icon) {
    const Icon = cockpitIcon(note.icon)
    return (
      <div data-slot="note-line" data-tone={note.tone} data-icon={note.iconSlot} className={cn('flex items-start gap-2 px-0.5 text-xs', note.tone === 'danger' ? 'text-danger' : 'text-muted-foreground')}>
        <span aria-hidden="true" className="mt-[-1px] flex size-5 shrink-0 items-center justify-center rounded-full border border-border text-success">
          <Icon className="size-3" />
        </span>
        <span className="min-w-0 whitespace-pre-wrap break-words">{note.text}</span>
      </div>
    )
  }
  if (note.summary) {
    return (
      <Disclosure data-slot="note-line" data-tone={note.tone} data-summary="" className="group/summary min-w-0 px-0.5 text-xs">
        <DisclosureTrigger
          data-slot="note-summary-toggle"
          className="w-full min-w-0 gap-1 rounded-sm text-start text-muted-foreground hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring max-md:-my-2.5 max-md:min-h-tap pointer-coarse:-my-2.5 pointer-coarse:min-h-tap"
        >
          <span className="shrink-0 font-medium">Done summary</span>
          <span aria-hidden="true" className="min-w-0 truncate text-soft-foreground group-data-[state=open]/summary:hidden">
            · {note.text}
          </span>
        </DisclosureTrigger>
        <DisclosureContent>
          <div data-slot="note-summary" className="mbs-1 ps-[18px] text-soft-foreground [&_.thread-markdown]:space-y-1.5 [&_.thread-markdown_p]:my-0">
            <Markdown breaks sentAt={note.ts}>{note.text}</Markdown>
          </div>
        </DisclosureContent>
      </Disclosure>
    )
  }
  if (note.details && note.details.length > 0) {
    return (
      <Disclosure
        data-slot="note-line"
        data-tone={note.tone}
        className="min-w-0 px-0.5 text-xs"
      >
        <div className={cn('flex items-start gap-2', note.tone === 'danger' ? 'text-semantic-red' : 'text-soft-foreground')}>
          <span className="min-w-0 flex-1 whitespace-pre-wrap wrap-anywhere">
            {note.tone === 'danger' ? '✗ ' : null}
            {note.text}
          </span>
          <DisclosureTrigger
            data-slot="note-details-toggle"
            className="inline-flex shrink-0 gap-1 rounded-sm px-1.5 py-0.5 text-xs font-medium text-muted-foreground hover:bg-muted/50 hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring max-md:min-h-tap max-md:min-w-tap max-md:justify-center pointer-coarse:min-h-tap pointer-coarse:min-w-tap pointer-coarse:justify-center"
          >
            Details
          </DisclosureTrigger>
        </div>
        <DisclosureContent>
          <ul
            data-slot="note-details"
            className="mbs-1.5 flex flex-col gap-1 border-s border-border ps-3 font-mono text-xs text-muted-foreground"
          >
            {note.details.map((detail, index) => (
              <li key={`${detail.source}:${index}`} className="min-w-0 whitespace-pre-wrap wrap-anywhere">
                <span className="font-sans font-medium text-foreground">
                  {FAILURE_DETAIL_LABELS[detail.source]}:{' '}
                </span>
                {detail.text}
              </li>
            ))}
          </ul>
        </DisclosureContent>
      </Disclosure>
    )
  }
  return (
    <div
      data-slot="note-line"
      data-tone={note.tone}
      className={cn('px-0.5 text-xs whitespace-pre-wrap break-words', note.tone === 'danger' ? 'text-semantic-red' : 'text-soft-foreground')}
    >
      {note.tone === 'danger' ? '✗ ' : null}
      {note.text}
    </div>
  )
}
