import { type ReactNode, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { CheckIcon, CircleIcon, ExternalLinkIcon, Loader2Icon, PencilIcon, ShieldAlertIcon, SparklesIcon, XIcon } from 'lucide-react'
import type { ApiRun, CardField, CardUiDescriptor, SupervisorCard } from '@open-mercato/cezar-api-client'
import { useDismissRunCard, useSubmitRunCard } from '@/api/queries'
import { Button } from '@/components/ui/button'
import { DisclosureButton } from '@/components/ui/disclosure'
import { Sheet, SheetContent, SheetTitle } from '@/components/ui/sheet'
import { toast } from '@/components/ui/toaster'
import {
  applyQuestionFieldToDraft,
  barrierCounterLabel,
  cardFieldsOf,
  cardLinkPill,
  describeCardActionError,
  describeResumeRefusal,
  groupOpenCards,
  hasMissingRequiredField,
  initialCardValues,
  layoutCardFields,
  openQuestionAskRequestId,
  questionDraftToValues,
  submitButtonLabel,
  submittingButtonLabel,
} from '@/lib/supervisor-cards'
import { useIsDesktop } from '@/lib/use-desktop'
import { cn } from '@/lib/utils'
import { useAnswerDraft } from '@/routes/task-thread/answer-draft'
import { Markdown } from '@/routes/task-thread/markdown'
import { CardFieldControl } from './supervisor-card-fields'

/**
 * Shared grouped Supervisor Card stack rendered above the task-thread composer and inside the
 * Activity triage drawer (`.ai/specs/2026-12-06-supervisor-cards.md` §5, Recorded Decision D1).
 *
 * Groups open/submitting cards into:
 *  (1) blocking cards (with barrier counter header when >1 open),
 *  (2) non-blocking `operator` cards,
 *  (3) non-blocking `supervisor` / `manual` compact checklist rows.
 */
export interface QuestionCardFold {
  folded: boolean
  onFoldChange: (folded: boolean) => void
}

export interface SupervisorCardStackProps {
  run: Pick<ApiRun, 'id' | 'status' | 'cards' | 'cardUis'>
  projectId?: string | undefined
  hostId?: string | undefined
  surface?: 'thread' | 'drawer'
  /** Ask id backing the shared `useAnswerDraft` store for an open `question` card. */
  questionAskId?: string | undefined
  /** Fold state for an open `question` card in the thread dock (phone / beside Question view). */
  questionFold?: QuestionCardFold | undefined
  /** Fired after the last open card settles cleanly without a resume refusal. */
  onAllResolved?: (() => void) | undefined
}

interface RefusalNotice {
  id: string
  message: string
}

export function SupervisorCardStack({
  run,
  projectId,
  hostId,
  surface = 'thread',
  questionAskId,
  questionFold,
  onAllResolved,
}: SupervisorCardStackProps) {
  const submitMutation = useSubmitRunCard(run.id, projectId, hostId)
  const dismissMutation = useDismissRunCard(run.id, projectId, hostId)
  const effectiveQuestionAskId = questionAskId ?? openQuestionAskRequestId(run.cards)
  const questionDraft = useAnswerDraft(run.id, effectiveQuestionAskId)
  const [inFlight, setInFlight] = useState<Record<string, 'submit' | 'dismiss'>>({})
  const [errors, setErrors] = useState<Record<string, string>>({})
  const [formValues, setFormValues] = useState<Record<string, Record<string, unknown>>>({})
  const [notices, setNotices] = useState<RefusalNotice[]>([])

  useEffect(() => {
    setInFlight({})
    setErrors({})
    setFormValues({})
    setNotices([])
  }, [run.id])

  const grouped = groupOpenCards(run.cards)
  const openCount = grouped.blocking.length + grouped.operator.length + grouped.supervisor.length
  if (openCount === 0 && notices.length === 0) return null

  const isLinkedAskCard = (card: SupervisorCard): boolean =>
    card.kind === 'question'
    && effectiveQuestionAskId !== undefined
    && card.payload.askRequestId === effectiveQuestionAskId

  const getValues = (card: SupervisorCard, fields: readonly CardField[]): Record<string, unknown> =>
    isLinkedAskCard(card)
      ? questionDraftToValues(fields, questionDraft.draft)
      : { ...initialCardValues(fields), ...formValues[card.id] }

  const setFieldValue = (card: SupervisorCard, fields: readonly CardField[], fieldId: string, next: unknown) => {
    if (isLinkedAskCard(card)) {
      questionDraft.update((prev) => applyQuestionFieldToDraft(fields, fieldId, next, prev))
      return
    }
    setFormValues((prev) => ({
      ...prev,
      [card.id]: { ...prev[card.id], [fieldId]: next },
    }))
  }

  const clearInFlight = (cardId: string) => {
    setInFlight((prev) => {
      const next = { ...prev }
      delete next[cardId]
      return next
    })
  }

  const clearError = (cardId: string) => {
    setErrors((prev) => {
      if (!(cardId in prev)) return prev
      const next = { ...prev }
      delete next[cardId]
      return next
    })
  }

  const handleSubmit = async (card: SupervisorCard, fields: readonly CardField[]) => {
    if (inFlight[card.id] !== undefined || card.phase === 'submitting') return
    clearError(card.id)
    setInFlight((prev) => ({ ...prev, [card.id]: 'submit' }))
    const hasInteractive = fields.some((field) => field.type !== 'display')
    const values = hasInteractive ? getValues(card, fields) : undefined
    try {
      const response = await submitMutation.mutateAsync({ cardId: card.id, values })
      if (isLinkedAskCard(card)) questionDraft.clear()
      if (!response.resumed && response.resumeRefusal) {
        const message = describeResumeRefusal(response.resumeRefusal, card.title)
        setNotices((prev) => [...prev.filter((item) => item.id !== card.id), { id: card.id, message }])
        if (surface === 'drawer') toast(message)
      } else if (openCount <= 1) {
        onAllResolved?.()
      }
    } catch (error) {
      setErrors((prev) => ({ ...prev, [card.id]: describeCardActionError(error, 'submit') }))
    } finally {
      clearInFlight(card.id)
    }
  }

  const handleDismiss = async (card: SupervisorCard) => {
    if (card.blocking || inFlight[card.id] !== undefined || card.phase === 'submitting') return
    clearError(card.id)
    setInFlight((prev) => ({ ...prev, [card.id]: 'dismiss' }))
    try {
      await dismissMutation.mutateAsync(card.id)
      if (openCount <= 1) onAllResolved?.()
    } catch (error) {
      setErrors((prev) => ({ ...prev, [card.id]: describeCardActionError(error, 'dismiss') }))
    } finally {
      clearInFlight(card.id)
    }
  }

  const barrierHeader = barrierCounterLabel(grouped.blocking.length)
  const renderCard = (card: SupervisorCard, variant: 'blocking' | 'operator' | 'checklist') => {
    const ui = run.cardUis?.[card.id]
    const fields = cardFieldsOf(card, ui)
    const linkedAsk = isLinkedAskCard(card)
    return (
      <SupervisorCardItem
        key={card.id}
        card={card}
        ui={ui}
        runStatus={run.status}
        projectId={projectId}
        variant={variant}
        inFlight={inFlight[card.id]}
        error={errors[card.id]}
        values={getValues(card, fields)}
        fold={linkedAsk ? questionFold : undefined}
        askId={linkedAsk ? effectiveQuestionAskId : undefined}
        onFieldChange={(nextFields, fieldId, value) => setFieldValue(card, nextFields, fieldId, value)}
        onSubmit={(nextFields) => void handleSubmit(card, nextFields)}
        onDismiss={() => void handleDismiss(card)}
      />
    )
  }

  return (
    <section
      data-slot="supervisor-card-stack"
      data-surface={surface}
      aria-label="Action items"
      className={cn(
        'flex min-w-0 flex-col gap-2',
        surface === 'thread' && 'max-h-[min(60dvh,28rem)] overflow-y-auto md:max-h-[min(64dvh,34rem)]',
      )}
    >
      {notices.map((notice) => (
        <div
          key={notice.id}
          data-slot="card-resume-notice"
          role="status"
          className="flex items-start gap-2 rounded-lg border border-pending/40 bg-card px-3 py-2 text-xs text-semantic-amber"
        >
          <p className="min-w-0 flex-1 leading-relaxed break-words">{notice.message}</p>
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            aria-label="Dismiss notice"
            onClick={() => setNotices((prev) => prev.filter((item) => item.id !== notice.id))}
          >
            <XIcon aria-hidden="true" className="size-3.5" />
          </Button>
        </div>
      ))}

      {grouped.blocking.length > 0 ? (
        <div
          data-slot="card-group-blocking"
          className="flex flex-col overflow-clip rounded-xl border border-pending/45 bg-card"
        >
          {barrierHeader ? (
            <div
              data-slot="card-barrier-header"
              className="flex items-center gap-2 border-b border-pending/30 bg-pending/[0.08] px-3 py-2 text-xs font-semibold text-semantic-amber"
            >
              <ShieldAlertIcon aria-hidden="true" className="size-3.5 shrink-0" />
              <span className="min-w-0 break-words">{barrierHeader}</span>
            </div>
          ) : null}
          <div className="divide-y divide-border">
            {grouped.blocking.map((card) => renderCard(card, 'blocking'))}
          </div>
        </div>
      ) : null}

      {grouped.operator.length > 0 ? (
        <div data-slot="card-group-operator" className="flex flex-col gap-2">
          {grouped.operator.map((card) => (
            <div key={card.id} className="overflow-clip rounded-xl border border-accent-strong/35 bg-card">
              {renderCard(card, 'operator')}
            </div>
          ))}
        </div>
      ) : null}

      {grouped.supervisor.length > 0 ? (
        <div
          data-slot="card-group-supervisor"
          className="flex flex-col divide-y divide-border overflow-clip rounded-xl border border-border bg-card"
        >
          {grouped.supervisor.map((card) => renderCard(card, 'checklist'))}
        </div>
      ) : null}
    </section>
  )
}

interface SupervisorCardItemProps {
  card: SupervisorCard
  ui?: CardUiDescriptor | undefined
  runStatus: ApiRun['status']
  projectId: string | undefined
  variant: 'blocking' | 'operator' | 'checklist'
  inFlight: 'submit' | 'dismiss' | undefined
  error: string | undefined
  values: Record<string, unknown>
  fold?: QuestionCardFold | undefined
  askId?: string | undefined
  onFieldChange: (fields: readonly CardField[], fieldId: string, value: unknown) => void
  onSubmit: (fields: readonly CardField[]) => void
  onDismiss: () => void
}

function CardVariantBadge({ variant }: { variant: 'blocking' | 'operator' | 'checklist' }) {
  if (variant === 'blocking') {
    return (
      <span className="inline-flex shrink-0 items-center rounded-sm bg-inbox-count px-1.5 py-px text-xs font-semibold text-inbox-count-foreground">
        Required
      </span>
    )
  }
  if (variant === 'operator') {
    return (
      <span className="inline-flex shrink-0 items-center gap-1 rounded-sm border border-accent-strong/35 bg-accent-strong/10 px-1.5 py-px text-xs font-semibold text-accent-text">
        <SparklesIcon aria-hidden="true" className="size-3" />
        Operator
      </span>
    )
  }
  return null
}

function CardLinkPill({ link }: { link: { href: string; label: string } | undefined }) {
  if (!link) return null
  return (
    <a
      href={link.href}
      target="_blank"
      rel="noopener noreferrer"
      data-slot="card-link-pill"
      className="inline-flex max-w-full min-w-0 items-center gap-1 rounded-sm border border-border bg-muted px-2 py-0.5 text-xs font-medium text-link-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-link-foreground pointer-hover:bg-sidebar-row-hover touch:min-h-tap"
    >
      <span className="truncate">{link.label}</span>
      <ExternalLinkIcon aria-hidden="true" className="size-3 shrink-0" />
    </a>
  )
}

function QuestionCardFoldedRow({
  card,
  askId,
  onOpen,
}: {
  card: SupervisorCard
  askId: string | undefined
  onOpen: () => void
}) {
  return (
    <article
      data-slot="supervisor-card"
      data-card-id={card.id}
      data-card-kind={card.kind}
      data-card-authority={card.authority}
      data-card-blocking={String(card.blocking)}
      data-card-phase={card.phase}
      data-folded="true"
      data-ask-id={askId}
    >
      <DisclosureButton
        data-slot="ask-folded-row"
        open={false}
        onClick={onOpen}
        className="min-h-tap w-full min-w-0 justify-between px-3 py-2 text-start text-xs font-medium text-foreground focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-link-foreground pointer-hover:bg-sidebar-row-hover"
      >
        <span className="inline-flex shrink-0 items-center rounded-sm bg-inbox-count px-1.5 py-px text-xs font-semibold text-inbox-count-foreground">
          Question
        </span>
        <span className="min-w-0 flex-1 truncate">{card.title}</span>
        <span className="sr-only">Open the question</span>
      </DisclosureButton>
    </article>
  )
}

/** Submit waits for every required field and until every engine field's form value is what its pills show. */
function submitBlocked(
  fields: readonly CardField[],
  values: Record<string, unknown>,
  engineReady: Readonly<Record<string, boolean>>,
): boolean {
  return hasMissingRequiredField(fields, values)
    || fields.some((field) => field.type === 'engine' && engineReady[field.id] !== true)
}

function SupervisorCardItem({
  card,
  ui,
  runStatus,
  projectId,
  variant,
  inFlight,
  error,
  values,
  fold,
  askId,
  onFieldChange,
  onSubmit,
  onDismiss,
}: SupervisorCardItemProps) {
  const [engineReady, setEngineReady] = useState<Record<string, boolean>>({})
  if (fold?.folded) {
    return <QuestionCardFoldedRow card={card} askId={askId} onOpen={() => fold.onFoldChange(false)} />
  }

  const link = cardLinkPill(card)
  const rawFields = cardFieldsOf(card, ui)
  const fields = link
    ? rawFields.filter((field) => !(field.type === 'display' && field.href === link.href))
    : rawFields
  const serverSubmitting = card.phase === 'submitting'
  const busy = inFlight !== undefined || serverSubmitting
  const submitting = inFlight === 'submit' || serverSubmitting
  const dismissing = inFlight === 'dismiss'
  const missingRequired = submitBlocked(fields, values, engineReady)
  const submitLabel = submitting ? submittingButtonLabel(card, runStatus) : submitButtonLabel(card, runStatus, ui)
  const dismissLabel = ui?.dismissLabel?.trim() || 'Dismiss'
  const allowDismiss = !card.blocking
  const actions = (
    <CardActionButtons
      cardTitle={card.title}
      submitLabel={submitLabel}
      dismissLabel={dismissLabel}
      allowDismiss={allowDismiss}
      busy={busy}
      submitting={submitting}
      dismissing={dismissing}
      missingRequired={missingRequired}
      onSubmit={() => onSubmit(fields)}
      onDismiss={onDismiss}
    />
  )

  return (
    <article
      data-slot="supervisor-card"
      data-card-id={card.id}
      data-card-kind={card.kind}
      data-card-authority={card.authority}
      data-card-blocking={String(card.blocking)}
      data-card-phase={busy ? 'submitting' : card.phase}
      data-folded={fold ? 'false' : undefined}
      data-ask-id={askId}
      aria-busy={busy || undefined}
      className={cn(
        'flex min-w-0 flex-col gap-2 px-3 py-2.5',
        variant === 'checklist' && 'gap-2',
      )}
    >
      <div className="flex min-w-0 flex-wrap items-start justify-between gap-2">
        <div className="flex min-w-0 flex-1 items-start gap-2">
          <CardLeadingGlyph variant={variant} busy={submitting} />
          <div className="flex min-w-0 flex-1 flex-col gap-1">
            <div className="flex min-w-0 flex-wrap items-center gap-1.5">
              <CardVariantBadge variant={variant} />
              <h3 className="min-w-0 text-[13px] leading-snug font-medium break-words text-foreground">
                {card.title}
              </h3>
              <CardLinkPill link={link} />
            </div>
            {card.context ? <CardContext context={card.context} clampable={card.kind !== 'question'} /> : null}
          </div>
        </div>
        {fields.length === 0 ? actions : null}
        {fold ? (
          <DisclosureButton
            data-slot="ask-fold"
            open
            title="Fold the question"
            aria-label="Fold question"
            onClick={() => fold.onFoldChange(true)}
            className="shrink-0 rounded-md px-1.5 py-1 text-muted-foreground focus-visible:outline-2 focus-visible:outline-link-foreground pointer-hover:bg-sidebar-row-hover max-md:min-h-tap max-md:min-w-tap touch:min-h-tap touch:min-w-tap"
          >
            <span className="sr-only">Fold question</span>
          </DisclosureButton>
        ) : null}
      </div>

      {fields.length > 0 ? (
        <CardFieldsGrid
          cardTitle={card.title}
          fields={fields}
          values={values}
          disabled={busy}
          projectId={projectId}
          onFieldChange={(fieldId, next) => onFieldChange(fields, fieldId, next)}
          onEngineReady={(fieldId, ready) => setEngineReady((prev) => (prev[fieldId] === ready ? prev : { ...prev, [fieldId]: ready }))}
        />
      ) : null}

      {fields.length > 0 ? (
        <div
          data-slot="card-actions"
          className="flex flex-wrap items-center justify-end gap-2 max-md:sticky max-md:bottom-0 max-md:-mx-3 max-md:border-t max-md:border-border max-md:bg-card max-md:px-3 max-md:py-2"
        >
          {actions}
        </div>
      ) : null}

      {error ? (
        <p data-slot="card-error" role="alert" className="text-xs leading-snug break-words text-semantic-red">
          {error}
        </p>
      ) : null}
    </article>
  )
}

const WIDE_FIELD_TYPES: ReadonlySet<CardField['type']> = new Set(['display', 'single_select', 'multi_select', 'engine'])

function isWideField(field: CardField): boolean {
  return WIDE_FIELD_TYPES.has(field.type) || (field.type === 'text' && field.multiline === true)
}

function CardFieldsGrid({
  cardTitle,
  fields,
  values,
  disabled,
  projectId,
  onFieldChange,
  onEngineReady,
}: {
  cardTitle: string
  fields: readonly CardField[]
  values: Record<string, unknown>
  disabled: boolean
  projectId: string | undefined
  onFieldChange: (fieldId: string, next: unknown) => void
  onEngineReady: (fieldId: string, ready: boolean) => void
}) {
  const desktop = useIsDesktop()
  const renderControl = (field: CardField, multilineRows?: number) => (
    <div key={field.id} data-field-id={field.id} className="min-w-0">
      <CardFieldControl
        field={field}
        value={values[field.id]}
        disabled={disabled}
        multilineRows={multilineRows}
        projectId={projectId}
        onChange={(next) => onFieldChange(field.id, next)}
        onReadyChange={(ready) => onEngineReady(field.id, ready)}
      />
    </div>
  )
  return (
    <div data-slot="card-fields" className="grid grid-cols-1 gap-2 sm:grid-cols-2">
      {layoutCardFields(fields, !desktop).map((item) => {
        if (item.kind === 'toggles') {
          return (
            <div key={`toggles:${item.fields[0]!.id}`} data-slot="card-toggles" className="min-w-0 divide-y divide-border sm:col-span-2">
              {item.fields.map((field) => renderControl(field))}
            </div>
          )
        }
        if (item.kind === 'detail') {
          return (
            <div key={`detail:${item.fields[0]!.id}`} className="min-w-0 sm:col-span-2">
              <CardDetailSheet
                cardTitle={cardTitle}
                fields={item.fields}
                values={values}
                disabled={disabled}
                renderControl={renderControl}
              />
            </div>
          )
        }
        return (
          <div key={item.field.id} className={cn('min-w-0', isWideField(item.field) && 'sm:col-span-2')}>
            {renderControl(item.field)}
          </div>
        )
      })}
    </div>
  )
}

function isMissingText(field: Extract<CardField, { type: 'text' }>, values: Record<string, unknown>): boolean {
  const value = values[field.id]
  return field.required === true && (typeof value !== 'string' || value.trim().length === 0)
}

/** Phone: one preview row for the detail fields; the fields themselves are edited in a bottom sheet. */
function CardDetailSheet({
  cardTitle,
  fields,
  values,
  disabled,
  renderControl,
}: {
  cardTitle: string
  fields: Extract<CardField, { type: 'text' }>[]
  values: Record<string, unknown>
  disabled: boolean
  renderControl: (field: CardField, multilineRows?: number) => ReactNode
}) {
  const [open, setOpen] = useState(false)
  const previewRef = useRef<HTMLButtonElement>(null)
  const first = fields[0]!
  const firstValue = values[first.id]
  const preview = typeof firstValue === 'string' && firstValue.trim().length > 0 ? firstValue : undefined
  const missing = fields.some((field) => isMissingText(field, values))
  return (
    <>
      <button
        type="button"
        ref={previewRef}
        data-slot="card-detail-preview"
        aria-haspopup="dialog"
        disabled={disabled}
        onClick={() => setOpen(true)}
        className="flex min-h-tap w-full min-w-0 items-center gap-2 rounded-md border border-border bg-background px-2.5 py-1.5 text-start focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-link-foreground disabled:opacity-50"
      >
        <span className="min-w-0 flex-1">
          <span className="block text-xs leading-tight font-normal text-muted-foreground">
            {first.label}
            {missing ? <span className="text-semantic-amber" aria-hidden="true"> *</span> : null}
          </span>
          <span className={cn('line-clamp-2 text-xs leading-snug font-normal break-words', preview ? 'text-foreground' : 'text-muted-foreground')}>
            {preview ?? first.placeholder ?? 'Empty'}
          </span>
        </span>
        <PencilIcon aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
      </button>
      <Sheet open={open} onOpenChange={setOpen}>
        <SheetContent
          side="bottom"
          showCloseButton={false}
          aria-describedby={undefined}
          onOpenAutoFocus={(event) => event.preventDefault()}
          onCloseAutoFocus={(event) => {
            // The preview row is a plain button, not a SheetTrigger: Radix has no trigger to refocus.
            if (previewRef.current?.isConnected) {
              event.preventDefault()
              previewRef.current.focus()
            }
          }}
          className="max-h-[88dvh] gap-0 rounded-t-2xl pt-2"
        >
          <div className="px-4 pt-2 pb-3">
            <SheetTitle className="text-[15px]">{cardTitle}</SheetTitle>
          </div>
          <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto overscroll-contain px-4 pb-3">
            {fields.map((field) => renderControl(field, field.multiline ? 8 : undefined))}
          </div>
          <div className="flex shrink-0 items-center justify-end gap-2 border-t border-border px-4 py-3">
            <Button type="button" size="sm" variant="outline" onClick={() => setOpen(false)}>Done</Button>
          </div>
        </SheetContent>
      </Sheet>
    </>
  )
}

/**
 * Card context. On a phone a long context of a non-question card shows three lines with a
 * "Show more" row below it; expanded, the full Markdown shows with a "Show less" row. The
 * Markdown (its links render as buttons) never sits inside the fold button.
 */
function CardContext({ context, clampable }: { context: string; clampable: boolean }) {
  const desktop = useIsDesktop()
  const clamp = clampable && !desktop
  const [expanded, setExpanded] = useState(false)
  const [overflowing, setOverflowing] = useState(false)
  const clampedRef = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const node = clampedRef.current
    if (!clamp || !node) return
    const measure = () => setOverflowing(node.scrollHeight > node.clientHeight + 1)
    measure()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(measure)
    observer.observe(node)
    return () => observer.disconnect()
  }, [clamp, context, expanded])

  const textClass = 'min-w-0 text-xs leading-relaxed break-words text-muted-foreground'
  if (!clamp) {
    return <div data-slot="card-context" className={textClass}><Markdown breaks>{context}</Markdown></div>
  }
  return (
    <div data-slot="card-context" data-expanded={expanded || undefined} className={cn('flex shrink-0 flex-col', textClass)}>
      <div ref={clampedRef} className={cn(!expanded && 'line-clamp-3 [&_p]:inline')}>
        <Markdown breaks>{context}</Markdown>
      </div>
      {expanded || overflowing ? (
        <DisclosureButton
          open={expanded}
          onClick={() => setExpanded(!expanded)}
          className="min-h-tap w-full shrink-0 text-start text-xs font-medium text-muted-foreground focus-visible:outline-2 focus-visible:outline-link-foreground"
        >
          {expanded ? 'Show less' : 'Show more'}
        </DisclosureButton>
      ) : null}
    </div>
  )
}

function CardLeadingGlyph({ variant, busy }: { variant: 'blocking' | 'operator' | 'checklist'; busy: boolean }) {
  if (busy) {
    return (
      <span className="flex size-5 shrink-0 items-center justify-center text-semantic-amber" aria-hidden="true">
        <Loader2Icon className="size-3.5 motion-safe:animate-spin" />
      </span>
    )
  }
  if (variant === 'checklist') {
    return (
      <span className="flex size-5 shrink-0 items-center justify-center text-muted-foreground" aria-hidden="true">
        <CircleIcon className="size-3.5" />
      </span>
    )
  }
  return null
}

function CardActionButtons({
  cardTitle,
  submitLabel,
  dismissLabel,
  allowDismiss,
  busy,
  submitting,
  dismissing,
  missingRequired,
  onSubmit,
  onDismiss,
}: {
  cardTitle: string
  submitLabel: string
  dismissLabel: string
  allowDismiss: boolean
  busy: boolean
  submitting: boolean
  dismissing: boolean
  missingRequired: boolean
  onSubmit: () => void
  onDismiss: () => void
}) {
  return (
    <div className="flex shrink-0 flex-wrap items-center gap-2">
      {allowDismiss ? (
        <Button
          type="button"
          size="sm"
          variant="outline"
          data-action="card-dismiss"
          aria-label={`${dismissLabel} ${cardTitle}`}
          disabled={busy}
          onClick={onDismiss}
        >
          {dismissing ? 'Dismissing…' : dismissLabel}
        </Button>
      ) : null}
      <Button
        type="button"
        size="sm"
        variant="primary"
        data-action="card-submit"
        aria-label={`${submitLabel}: ${cardTitle}`}
        disabled={busy || missingRequired}
        onClick={onSubmit}
      >
        {submitting ? (
          <Loader2Icon aria-hidden="true" className="size-3.5 motion-safe:animate-spin" />
        ) : (
          <CheckIcon aria-hidden="true" className="size-3.5" />
        )}
        <span>{submitLabel}</span>
      </Button>
    </div>
  )
}
