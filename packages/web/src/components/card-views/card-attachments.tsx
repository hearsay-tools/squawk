import { useState, type ReactNode } from 'react'
import { CheckIcon, CircleIcon } from 'lucide-react'
import type { CardArtifactRef, CardAttachment } from '@open-mercato/cezar-api-client/contract/card-attachments'
import { ApiError, artifactUrl } from '@/api/client'
import { useProjectScope } from '@/api/project-scope-context'
import { useArtifactMetadata } from '@/api/queries'
import { Button } from '@/components/ui/button'
import { Skeleton } from '@/components/ui/skeleton'
import { ZoomableImage } from '@/components/zoomable-image'
import { cn } from '@/lib/utils'
import { Markdown } from '@/routes/task-thread/markdown'
import { TaskFileScope } from '@/routes/task-thread/task-file-scope'
import { DecisionTaskLink } from '@/routes/task-thread/decision-links'
import { CardViewErrorBoundary } from './error-boundary'

/**
 * A card's typed attachments (`.ai/specs/2026-12-22-decision-cards.md` §2). Every surface draws them
 * with this one component: the dock, or a view that places them itself (`drawsContent`, `own`). Text from the agent stays
 * text: table and checklist cells are plain, Markdown shows HTML tags as typed and loads no image,
 * and an `image` comes only from the cockpit's own artifact route.
 */
export function CardAttachments({ attachments, runId, projectId, className }: {
  attachments: readonly CardAttachment[] | undefined
  runId: string
  /** The card's project, when it is not the active one. */
  projectId: string | undefined
  className?: string | undefined
}) {
  if (!attachments?.length) return null
  return (
    <CardViewErrorBoundary
      resetKey={`attachments:${JSON.stringify(attachments)}`}
      fallback={<p data-slot="card-attachments" className="text-xs text-muted-foreground">The attachments could not be shown.</p>}
    >
      <TaskFileScope runId={runId} projectId={projectId}>
        <section data-slot="card-attachments" aria-label="Attachments" className={cn(
          // A focused link scrolls clear of the sticky row that follows: the card's buttons or "Go to the answer".
          'flex min-w-0 flex-col gap-3 [&_:is(a,button,[tabindex])]:scroll-mb-16',
          className,
        )}>
          {attachments.map((attachment, index) => (
            <div key={attachmentKey(attachment, index)} data-slot="card-attachment" data-type={attachment.type} className="min-w-0">
              <AttachmentBody attachment={attachment} projectId={projectId} />
            </div>
          ))}
        </section>
      </TaskFileScope>
    </CardViewErrorBoundary>
  )
}

/** Names the file, so a card that replaces one starts without the old file's failed or zoomed state. */
function attachmentKey(attachment: CardAttachment, index: number): string {
  return 'artifact' in attachment ? `${index}:${attachment.artifact.runId}:${attachment.artifact.artifactId}` : String(index)
}

function AttachmentBody({ attachment, projectId }: { attachment: CardAttachment; projectId: string | undefined }) {
  switch (attachment.type) {
    case 'image': return <ImageAttachment artifact={attachment.artifact} alt={attachment.alt} projectId={projectId} />
    case 'artifact': return <ArtifactAttachment artifact={attachment.artifact} label={attachment.label} projectId={projectId} />
    case 'table': return <TableAttachment columns={attachment.columns} rows={attachment.rows} />
    case 'checklist': return <ChecklistAttachment items={attachment.items} />
    case 'markdown': return <div className="text-[13px] wrap-break-word"><Markdown document breaks literalHtml>{attachment.text}</Markdown></div>
  }
}

/** The published artifact behind an attachment. `gone`: the server answered that it holds no such
 *  file; `unread`: the read failed, so the file can still exist. */
function useAttachedArtifact(artifact: CardArtifactRef, cardProjectId: string | undefined) {
  const { projectId: scope, hostId } = useProjectScope()
  const projectId = cardProjectId ?? scope ?? undefined
  const metadata = useArtifactMetadata(artifact.runId, artifact.artifactId, projectId)
  const gone = metadata.error instanceof ApiError && metadata.error.status === 404
  const href = `${projectId ? `/p/${encodeURIComponent(projectId)}` : ''}/tasks/${artifact.runId}/report?artifact=${artifact.artifactId}`
  return {
    projectId, hostId, href,
    state: metadata.isSuccess ? 'ready' as const : gone ? 'gone' as const : metadata.isError ? 'unread' as const : 'pending' as const,
    retry: () => void metadata.refetch(),
  }
}

function AttachmentNotice({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div data-slot="card-attachment-notice" className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 rounded-lg border border-dashed border-border px-3 py-2 text-xs text-muted-foreground">
      {children}
      <span className="min-w-0 wrap-anywhere">{label}</span>
    </div>
  )
}

const Gone = ({ label }: { label: string }) => (
  <AttachmentNotice label={label}><span className="font-medium text-foreground">Attachment no longer available</span></AttachmentNotice>
)

function Unread({ label, retry }: { label: string; retry: () => void }) {
  return (
    <AttachmentNotice label={label}>
      <span className="font-medium text-foreground">Could not load this attachment</span>
      <Button type="button" size="sm" variant="outline" aria-label={`Retry: ${label}`} onClick={retry}>Retry</Button>
    </AttachmentNotice>
  )
}

/** A failed image reads the metadata again, which tells a deleted file from one that did not load. */
function ImageAttachment({ artifact, alt, projectId }: { artifact: CardArtifactRef; alt: string; projectId: string | undefined }) {
  const file = useAttachedArtifact(artifact, projectId)
  const [failed, setFailed] = useState(false)
  if (file.state === 'gone') return <Gone label={alt} />
  if (file.state === 'unread' || failed) return <Unread label={alt} retry={() => { setFailed(false); file.retry() }} />
  return (
    <figure className="flex min-w-0 flex-col items-start gap-1">
      {file.state === 'pending' ? <Skeleton className="h-40 w-full max-w-sm" /> : (
        <ZoomableImage
          src={artifactUrl(artifact.runId, artifact.artifactId, 'image', file.projectId, file.hostId)}
          alt={alt}
          onError={() => { setFailed(true); file.retry() }}
          className="max-h-80 max-w-full rounded-lg border border-border object-contain"
        />
      )}
      <figcaption className="text-xs wrap-anywhere"><DecisionTaskLink internal href={file.href}>{alt}</DecisionTaskLink></figcaption>
    </figure>
  )
}

function ArtifactAttachment({ artifact, label, projectId }: { artifact: CardArtifactRef; label: string; projectId: string | undefined }) {
  const file = useAttachedArtifact(artifact, projectId)
  if (file.state === 'gone') return <Gone label={label} />
  if (file.state === 'unread') return <Unread label={label} retry={file.retry} />
  return <p className="text-[13px] wrap-anywhere"><DecisionTaskLink internal href={file.href}>{label}</DecisionTaskLink></p>
}

function TableAttachment({ columns, rows }: { columns: readonly string[]; rows: readonly (readonly string[])[] }) {
  const cell = 'min-w-24 max-w-72 max-md:max-w-48 px-2.5 py-1.5 text-start align-top wrap-break-word whitespace-pre-wrap'
  return (
    // Focusable: a wide table scrolls sideways inside the card, also from the keyboard.
    <div role="region" aria-label="Table" tabIndex={0} className="max-w-full overflow-x-auto rounded-lg border border-border focus-visible:outline-2 focus-visible:outline-link-foreground">
      <table className="min-w-full border-collapse text-xs max-md:w-max">
        <thead className="bg-muted">
          <tr>{columns.map((column, index) => <th key={index} scope="col" className={cn(cell, 'font-semibold')}>{column}</th>)}</tr>
        </thead>
        <tbody>
          {rows.map((row, rowIndex) => (
            <tr key={rowIndex} className="border-t border-border">
              {row.map((value, index) => <td key={index} className={cell}>{value}</td>)}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}

function ChecklistAttachment({ items }: { items: readonly { text: string; checked: boolean }[] }) {
  return (
    <ul className="flex min-w-0 flex-col gap-1 text-[13px]">
      {items.map((item, index) => {
        const Icon = item.checked ? CheckIcon : CircleIcon
        return (
          <li key={index} data-checked={item.checked} className="flex min-w-0 items-start gap-2">
            <Icon aria-hidden="true" className={cn('mt-[3px] size-3.5 shrink-0', item.checked ? 'text-semantic-green' : 'text-muted-foreground')} />
            <span className="min-w-0 wrap-anywhere"><span className="sr-only">{item.checked ? 'Done: ' : 'Not done: '}</span>{item.text}</span>
          </li>
        )
      })}
    </ul>
  )
}
