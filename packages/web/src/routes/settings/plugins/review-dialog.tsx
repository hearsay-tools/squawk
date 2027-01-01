import { useId, useRef, useState, type ComponentProps, type FormEvent, type ReactNode, type RefObject } from 'react'
import { pluginIdSchema, type InstalledPlugin, type PluginOperationRequest } from '@open-mercato/cezar-api-client/contract/plugin-management'
import { sharedHome, usePackageTarget } from '@/api/package-target'
import { renderPluginError } from '@/components/skipped-plugins-banner'
import { Dialog, DialogBody, DialogContent, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Sheet, SheetContent, SheetTitle } from '@/components/ui/sheet'
import { Skeleton } from '@/components/ui/skeleton'
import { useIsDesktop } from '@/lib/use-desktop'
import { ChangeButton, OFF_REASON_ID, OffReason } from './change-button'
import { changeRequest, finishedReview, reviewRequest, type FinishedReview, type ReviewFlow } from './changes-state'
import { failureText, installedAlready, isReview, lostText, offReason, progressText, subjectName, type Blocked, type PluginSubject } from './operation-text'
import { ReviewDetails } from './review-details'

interface StepProps {
  readonly flow: ReviewFlow
  readonly plugins: readonly InstalledPlugin[]
  readonly blocked: Blocked
  /** Whether each change is off, also for the moment without a reason in `blocked`. */
  readonly busy: boolean
  readonly onRequest: (request: PluginOperationRequest) => void
}

interface Primary extends Pick<ComponentProps<typeof ChangeButton>, 'type' | 'form' | 'onClick'> {
  readonly label: string
  readonly off: boolean
  readonly reason: string | null
  readonly 'data-action'?: string
}

interface Step {
  readonly body: ReactNode
  readonly primary: Primary | null
  readonly closeLabel?: string
}

/** The errors that another review can solve. */
const REVIEW_AGAIN = new Set(['digest-mismatch', 'trust-required', 'declined', 'fetch-failed', 'locked', 'release-in-use', 'timeout', 'failed'])
/** The errors that another ID solves. */
const NEEDS_ID = new Set(['id-taken', 'id-required'])

/** The review of one package, then its install or update (spec 2026-12-25-plugin-marketplace § The page). */
export function ReviewDialog({ onClose, returnFocus, ...props }: StepProps & {
  onClose: () => void
  /** Moves the focus back to the page. `changed`: the dialog closed because its change worked. */
  returnFocus: (changed: boolean) => void
}) {
  const target = usePackageTarget()
  const { flow } = props
  const left = useRef(false)
  const leave = () => { left.current = true; onClose() }
  // The consent belongs to one review, so a new review starts without it.
  const [trusted, setTrusted] = useState<string | null>(null)
  const { body, primary, closeLabel = 'Close' } = useStep({ ...props, trusted, onTrust: setTrusted })
  const update = 'id' in flow.subject
  return (
    <ReviewFrame open={flow.open} onClose={leave} onOpened={() => { left.current = false }} onClosed={() => returnFocus(!left.current)}
      title={`${update ? 'Review the update of' : 'Review'} ${subjectName(flow.subject)}`}
      footer={<><Button type="button" variant="outline" onClick={leave}>{closeLabel}</Button>{primary ? <PrimaryButton {...primary} /> : null}</>}>
      {target && <p role="note">{sharedHome}</p>}
      {body}
      <OffReason text={primary?.reason ?? null} />
    </ReviewFrame>
  )
}

function PrimaryButton({ label, reason, ...props }: Primary) {
  return <ChangeButton {...props} {...(reason === null ? {} : { reasonId: OFF_REASON_ID })}>{label}</ChangeButton>
}

function useStep({ flow, plugins, blocked, busy, onRequest, trusted, onTrust }: StepProps & {
  trusted: string | null
  onTrust: (operation: string | null) => void
}): Step {
  const formId = useId()
  const button = (label: string) => ({ label, off: busy, reason: offReason(label, blocked) })
  const again: Primary = { ...button('Review again'), 'data-action': 'plugin-review-again', onClick: () => onRequest(reviewRequest(flow.subject)) }
  const review = finishedReview(flow.operation)
  if (review) {
    return readyStep({ review, refusal: flow.refusal, blocked, busy, trusted: trusted === review.id, onTrust: on => onTrust(on ? review.id : null), onRequest })
  }
  if (flow.refusal !== null) return { body: <Problem text={flow.refusal} />, primary: again }
  if (flow.gone !== null) {
    return isReview(flow.subject)
      ? { body: <Problem text="This review is gone, because Squawk restarted or another operation started. Review the plugin again." />, primary: again }
      : { body: <Problem text={lostText({ cause: flow.gone, subject: flow.subject })} />, primary: null }
  }
  if (flow.operation?.state === 'failed') {
    const { code } = flow.operation.error
    const problem = <Problem {...failureText(flow.operation, plugins)} />
    if (NEEDS_ID.has(code) && 'source' in flow.subject) {
      return {
        body: <>
          {problem}
          {installedAlready(flow.operation, plugins) ? <p>To install it a second time, choose another ID.</p> : null}
          <OtherId id={formId} label={code === 'id-taken' ? 'Another plugin ID' : 'Plugin ID'} subject={flow.subject} busy={busy} onRequest={onRequest} />
        </>,
        primary: { ...button('Review with this ID'), type: 'submit', form: formId },
      }
    }
    return { body: problem, primary: REVIEW_AGAIN.has(code) ? again : null }
  }
  return runningStep(flow)
}

function runningStep({ subject, review }: ReviewFlow): Step {
  const label = 'id' in subject ? 'Update' : 'Install'
  const primary: Primary = { label, off: true, reason: null }
  if (isReview(subject)) {
    return {
      primary,
      body: <>
        <p>Squawk gets the package and checks it. This installs nothing and runs no code of the plugin.</p>
        <div aria-hidden="true" className="flex flex-col gap-3"><Skeleton className="h-5 w-1/2" /><Skeleton className="h-4 w-3/4" /><Skeleton className="h-24 w-full" /></div>
      </>,
    }
  }
  return {
    primary,
    body: <>
      <p>{progressText(subject)}… This can take some minutes. You can close this window, and the {label.toLowerCase()} continues.</p>
      {review ? <ReviewDetails review={review.result.review} /> : null}
    </>,
  }
}

function readyStep({ review: operation, refusal, blocked, busy, trusted, onTrust, onRequest }: {
  review: FinishedReview
  refusal: string | null
  blocked: Blocked
  busy: boolean
  trusted: boolean
  onTrust: (trusted: boolean) => void
  onRequest: (request: PluginOperationRequest) => void
}): Step {
  const { review } = operation.result
  if (review.unchanged) return { body: <p>{review.id} {review.version} is up to date. There is nothing to update.</p>, primary: null }
  const label = review.previous === null ? 'Install' : 'Update'
  const reason = offReason(label, blocked)
    ?? (review.tier === 'third-party' && !trusted ? `${label} is off until you select “I trust the author of this plugin”.` : null)
  return {
    closeLabel: 'Cancel',
    primary: { label, off: reason !== null || busy, reason, 'data-action': 'plugin-change', onClick: () => onRequest(changeRequest(operation)) },
    body: <>
      {refusal === null ? null : <div ref={showOnMount}><Problem text={refusal} /></div>}
      <ReviewDetails review={review} />
      {review.tier === 'official' ? null : (
        <label className="flex min-h-tap cursor-pointer items-center gap-3 text-[13px] font-medium">
          <input type="checkbox" data-slot="plugin-trust" checked={trusted} onChange={event => onTrust(event.target.checked)}
            className="size-5 shrink-0 accent-accent-strong focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring" />
          I trust the author of this plugin
        </label>
      )}
    </>,
  }
}

/** The person pressed the button below a long review, so the reason above it can be out of sight. */
const showOnMount = (node: HTMLElement | null) => { node?.scrollIntoView?.({ block: 'nearest' }) }

function Problem({ text, message }: { text: string; message?: string | undefined }) {
  return (
    <div data-slot="plugin-problem" className="flex flex-col gap-2">
      <p className="[overflow-wrap:anywhere]">{renderPluginError(text)}</p>
      {message === undefined ? null : (
        <div className="flex flex-col gap-1">
          <p className="text-xs text-muted-foreground">Message of the command:</p>
          <p className="rounded-md bg-muted p-2 text-xs whitespace-pre-line [overflow-wrap:anywhere]">{message}</p>
        </div>
      )}
    </div>
  )
}

/** Another ID for the same package. The new review and its install both use it. */
function OtherId({ id, label, subject, busy, onRequest }: {
  id: string
  label: string
  subject: PluginSubject
  busy: boolean
  onRequest: (request: PluginOperationRequest) => void
}) {
  const [value, setValue] = useState('')
  const [invalid, setInvalid] = useState(false)
  const submit = (event: FormEvent) => {
    event.preventDefault()
    const name = pluginIdSchema.safeParse(value.trim())
    setInvalid(!name.success)
    if (name.success && !busy) onRequest(reviewRequest(subject, name.data))
  }
  return (
    <form id={id} onSubmit={submit} noValidate className="flex flex-col gap-2">
      <label htmlFor={`${id}-field`} className="text-[13px] font-medium">{label}</label>
      <Input id={`${id}-field`} data-slot="plugin-other-id" value={value} autoComplete="off" autoCapitalize="none" spellCheck={false}
        aria-invalid={invalid} aria-describedby={`${id}-hint`} onChange={event => { setValue(event.target.value); setInvalid(false) }} />
      <p id={`${id}-hint`} role={invalid ? 'alert' : undefined} className={invalid ? 'text-xs text-danger' : 'text-xs text-muted-foreground'}>
        {invalid ? 'Use a' : 'A'} lowercase letter, then up to 79 of a-z, 0-9, ".", "_" and "-".
      </p>
    </form>
  )
}

/** A dialog on a wide screen, a bottom sheet on a phone. The middle scrolls; the title and the buttons stay. */
function ReviewFrame({ open, title, footer, onClose, onOpened, onClosed, children }: {
  open: boolean
  title: string
  footer: ReactNode
  onClose: () => void
  onOpened: () => void
  /** The dialog is gone and the focus needs a place. */
  onClosed: () => void
  children: ReactNode
}) {
  const desktop = useIsDesktop()
  const heading = useRef<HTMLHeadingElement>(null)
  const onOpenChange = (next: boolean) => { if (!next) onClose() }
  const focus = {
    onOpenAutoFocus: (event: Event) => { event.preventDefault(); onOpened(); heading.current?.focus() },
    onCloseAutoFocus: (event: Event) => { event.preventDefault(); onClosed() },
  }
  const body = 'flex min-h-0 flex-col gap-3 text-[13px] text-foreground'
  if (desktop) {
    return (
      <Dialog open={open} onOpenChange={onOpenChange}>
        <DialogContent data-slot="plugin-review-dialog" showCloseButton={false} aria-describedby={undefined} className="sm:max-w-xl" {...focus}>
          <DialogHeader><Title as={DialogTitle} heading={heading} className="leading-snug">{title}</Title></DialogHeader>
          <DialogBody className={body}>{children}</DialogBody>
          <DialogFooter>{footer}</DialogFooter>
        </DialogContent>
      </Dialog>
    )
  }
  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent side="bottom" data-slot="plugin-review-dialog" showCloseButton={false} aria-describedby={undefined} className="max-h-[88dvh] gap-0 rounded-t-2xl pt-2" {...focus}>
        <div className="shrink-0 px-4 pt-2 pb-3"><Title as={SheetTitle} heading={heading} className="text-[15px]">{title}</Title></div>
        <div className={`${body} flex-1 overflow-y-auto overscroll-contain px-4 pb-3`}>{children}</div>
        <div className="flex shrink-0 flex-wrap items-center justify-end gap-2 border-t border-border px-4 pt-3 pb-[max(12px,env(safe-area-inset-bottom))]">{footer}</div>
      </SheetContent>
    </Sheet>
  )
}

function Title({ as: Heading, heading, className, children }: {
  as: typeof DialogTitle | typeof SheetTitle
  heading: RefObject<HTMLHeadingElement | null>
  className: string
  children: string
}) {
  const target = usePackageTarget()
  return <Heading ref={heading} tabIndex={-1} className={`text-start outline-hidden! [overflow-wrap:anywhere] ${className}`}>
    {target && <span className="block max-h-[20dvh] overflow-y-auto text-sm text-muted-foreground">{target.name}</span>}
    <span className="line-clamp-3">{children}</span>
  </Heading>
}
