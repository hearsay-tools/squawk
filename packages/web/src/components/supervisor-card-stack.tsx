import { type ReactNode, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { CheckIcon, CircleIcon, ExternalLinkIcon, Loader2Icon, ShieldAlertIcon, SparklesIcon, XIcon } from 'lucide-react'
import type { ApiRun, CardField, CardUiDescriptor, SupervisorCard } from '@open-mercato/cezar-api-client'
import { useDismissRunCard, useSubmitRunCard } from '@/api/queries'
import {
  CardDockReadyContext,
  CardViewErrorBoundary,
  StandaloneAskView,
  cardViewFor,
  fieldsView,
  hasCardCoveringHostAsk,
  resolveCardFields,
  type CardViewDefinition,
  type CardViewHost,
  type CardViewProps,
} from '@/components/card-views'
import { Button } from '@/components/ui/button'
import { DisclosureButton } from '@/components/ui/disclosure'
import { toast } from '@/components/ui/toaster'
import {
  barrierCounterLabel,
  cardLinkPill,
  describeCardActionError,
  describeResumeRefusal,
  groupOpenCards,
  hasMissingRequiredField,
  initialCardValues,
  submitButtonLabel,
  submittingButtonLabel,
} from '@/lib/supervisor-cards'
import { useIsDesktop } from '@/lib/use-desktop'
import { cn } from '@/lib/utils'
import { Markdown } from '@/routes/task-thread/markdown'

/**
 * Shared grouped Supervisor Card stack rendered above the task-thread composer and inside the
 * Activity triage drawer (`.ai/specs/2026-12-06-supervisor-cards.md` §5 and
 * `.ai/specs/2026-12-09-supervisor-card-views.md` §2).
 *
 * Groups open/submitting cards into:
 *  (1) blocking cards (with barrier counter header when >1 open),
 *  (2) non-blocking `operator` cards,
 *  (3) non-blocking `supervisor` / `manual` compact checklist rows.
 *
 * Each card draws with its registered view from `card-views/`, falling back to `fields`.
 */
export interface SupervisorCardStackProps {
  run: ApiRun
  projectId?: string | undefined
  hostId?: string | undefined
  surface?: 'thread' | 'drawer'
  /** Surface-owned data (pinned ask, reply delivery, fold, secondary actions) for registered views. */
  host?: CardViewHost | undefined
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
  host,
  onAllResolved,
}: SupervisorCardStackProps) {
  const submitMutation = useSubmitRunCard(run.id, projectId, hostId)
  const dismissMutation = useDismissRunCard(run.id, projectId, hostId)
  const compact = !useIsDesktop()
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
  const standaloneAsk = host?.ask && !hasCardCoveringHostAsk(run.cards, host.ask) ? host.ask : undefined
  if (openCount === 0 && notices.length === 0 && standaloneAsk === undefined) return null

  const getValues = (card: SupervisorCard, fields: readonly CardField[]): Record<string, unknown> => ({
    ...initialCardValues(fields),
    ...formValues[card.id],
  })

  const setFieldValue = (card: SupervisorCard, fieldId: string, next: unknown) => {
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

  const handleSubmit = async (
    card: SupervisorCard,
    fields: readonly CardField[],
    explicitValues?: Record<string, unknown>,
  ): Promise<string | undefined> => {
    if (inFlight[card.id] !== undefined || card.phase === 'submitting') {
      return 'This item is already being submitted.'
    }
    clearError(card.id)
    setInFlight((prev) => ({ ...prev, [card.id]: 'submit' }))
    const hasInteractive = fields.some((field) => field.type !== 'display')
    const values = explicitValues !== undefined
      ? explicitValues
      : hasInteractive
        ? getValues(card, fields)
        : undefined
    try {
      const response = await submitMutation.mutateAsync({ cardId: card.id, values })
      if (!response.resumed && response.resumeRefusal) {
        const message = describeResumeRefusal(response.resumeRefusal, card.title)
        setNotices((prev) => [...prev.filter((item) => item.id !== card.id), { id: card.id, message }])
        if (surface === 'drawer') toast(message)
      } else if (openCount <= 1 && standaloneAsk === undefined) {
        onAllResolved?.()
      }
      return undefined
    } catch (error) {
      const message = describeCardActionError(error, 'submit')
      setErrors((prev) => ({ ...prev, [card.id]: message }))
      return message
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
      if (openCount <= 1 && standaloneAsk === undefined) onAllResolved?.()
    } catch (error) {
      setErrors((prev) => ({ ...prev, [card.id]: describeCardActionError(error, 'dismiss') }))
    } finally {
      clearInFlight(card.id)
    }
  }

  const barrierHeader = barrierCounterLabel(grouped.blocking.length)
  const singleOwnFrameBlocking =
    grouped.blocking.length === 1
    && cardViewFor(grouped.blocking[0]!, run.cardUis?.[grouped.blocking[0]!.id], host).view.frame === 'own'
  const selfScrollingOwnFrame = isSingleSelfScrollingStack(openCount, notices.length, singleOwnFrameBlocking, standaloneAsk)

  const renderCard = (card: SupervisorCard, variant: 'blocking' | 'operator' | 'checklist', framedGroup: boolean) => {
    const ui = run.cardUis?.[card.id]
    const fields = resolveCardFields(card, ui)
    return (
      <SupervisorCardItem
        key={card.id}
        run={run}
        card={card}
        ui={ui}
        fields={fields}
        projectId={projectId}
        surface={surface}
        compact={compact}
        host={host}
        variant={variant}
        framedGroup={framedGroup}
        inFlight={inFlight[card.id]}
        error={errors[card.id]}
        values={getValues(card, fields)}
        onFieldChange={(fieldId, value) => setFieldValue(card, fieldId, value)}
        onSubmit={(nextFields, explicitValues) => handleSubmit(card, nextFields, explicitValues)}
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
        surface === 'thread' && !selfScrollingOwnFrame && 'max-h-[min(60dvh,28rem)] overflow-y-auto md:max-h-[min(64dvh,34rem)]',
      )}
    >
      <CardResumeNotices
        notices={notices}
        onDismiss={(id) => setNotices((prev) => prev.filter((item) => item.id !== id))}
      />

      <BlockingCardGroup
        cards={grouped.blocking}
        barrierHeader={barrierHeader}
        singleOwnFrame={singleOwnFrameBlocking}
        renderCard={(card) => renderCard(card, 'blocking', !singleOwnFrameBlocking)}
      />

      {standaloneAsk !== undefined && host !== undefined ? (
        <StandaloneAskView
          run={run}
          projectId={projectId}
          ask={standaloneAsk}
          host={host}
          surface={surface}
          compact={compact}
          onAnswered={openCount === 0 ? (host.onAnswered ?? onAllResolved) : undefined}
        />
      ) : null}

      <OperatorCardGroup
        cards={grouped.operator}
        run={run}
        host={host}
        renderCard={(card) => renderCard(card, 'operator', false)}
      />

      {grouped.supervisor.length > 0 ? (
        <div
          data-slot="card-group-supervisor"
          className="flex flex-col divide-y divide-border overflow-clip rounded-xl border border-border bg-card"
        >
          {grouped.supervisor.map((card) => renderCard(card, 'checklist', true))}
        </div>
      ) : null}
    </section>
  )
}

function isSingleSelfScrollingStack(
  openCount: number,
  noticeCount: number,
  singleOwnFrameBlocking: boolean,
  standaloneAsk: unknown,
): boolean {
  if (noticeCount > 0) return false
  if (openCount === 0 && standaloneAsk !== undefined) return true
  return openCount === 1 && singleOwnFrameBlocking && standaloneAsk === undefined
}

function CardResumeNotices({
  notices,
  onDismiss,
}: {
  notices: readonly RefusalNotice[]
  onDismiss: (id: string) => void
}) {
  return notices.map((notice) => (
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
        onClick={() => onDismiss(notice.id)}
      >
        <XIcon aria-hidden="true" className="size-3.5" />
      </Button>
    </div>
  ))
}

function BlockingCardGroup({
  cards,
  barrierHeader,
  singleOwnFrame,
  renderCard,
}: {
  cards: readonly SupervisorCard[]
  barrierHeader: string | undefined
  singleOwnFrame: boolean
  renderCard: (card: SupervisorCard) => ReactNode
}) {
  if (cards.length === 0) return null
  return (
    <div
      data-slot="card-group-blocking"
      className={cn(
        'flex flex-col',
        !singleOwnFrame && 'overflow-clip rounded-xl border border-pending/45 bg-card',
      )}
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
      <div className={cn(!singleOwnFrame && 'divide-y divide-border')}>
        {cards.map((card) => renderCard(card))}
      </div>
    </div>
  )
}

function OperatorCardGroup({
  cards,
  run,
  host,
  renderCard,
}: {
  cards: readonly SupervisorCard[]
  run: ApiRun
  host: CardViewHost | undefined
  renderCard: (card: SupervisorCard) => ReactNode
}) {
  if (cards.length === 0) return null
  return (
    <div data-slot="card-group-operator" className="flex flex-col gap-2">
      {cards.map((card) => {
        const ownFrame = cardViewFor(card, run.cardUis?.[card.id], host).view.frame === 'own'
        return (
          <div
            key={card.id}
            className={cn(!ownFrame && 'overflow-clip rounded-xl border border-accent-strong/35 bg-card')}
          >
            {renderCard(card)}
          </div>
        )
      })}
    </div>
  )
}

interface SupervisorCardItemProps {
  run: ApiRun
  card: SupervisorCard
  ui?: CardUiDescriptor | undefined
  fields: readonly CardField[]
  projectId: string | undefined
  surface: 'thread' | 'drawer'
  compact: boolean
  host: CardViewHost | undefined
  variant: 'blocking' | 'operator' | 'checklist'
  framedGroup: boolean
  inFlight: 'submit' | 'dismiss' | undefined
  error: string | undefined
  values: Record<string, unknown>
  onFieldChange: (fieldId: string, value: unknown) => void
  onSubmit: (fields: readonly CardField[], explicitValues?: Record<string, unknown>) => Promise<string | undefined>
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

function cardArticleAttrs(card: SupervisorCard, viewId: string, busy: boolean) {
  return {
    'data-slot': 'supervisor-card',
    'data-card-id': card.id,
    'data-card-kind': card.kind,
    'data-card-view': viewId,
    'data-card-authority': card.authority,
    'data-card-blocking': String(card.blocking),
    'data-card-phase': busy ? 'submitting' : card.phase,
    'aria-busy': busy || undefined,
  } as const
}

function DockCardShell({
  view,
  viewProps,
  cardViewProps,
  ui,
  variant,
  inFlight,
  link,
}: {
  view: CardViewDefinition<unknown>
  viewProps: unknown
  cardViewProps: Omit<CardViewProps<unknown>, 'viewProps'>
  ui: CardUiDescriptor | undefined
  variant: 'blocking' | 'operator' | 'checklist'
  inFlight: 'submit' | 'dismiss' | undefined
  link: { href: string; label: string } | undefined
}) {
  const [viewReady, setViewReady] = useState(
    () => !cardViewProps.fields.some((field) => field.type === 'engine'),
  )
  const { run, card, fields, values, busy, error, submit, submitLabel, dismiss } = cardViewProps
  const serverSubmitting = card.phase === 'submitting'
  const submitting = inFlight === 'submit' || serverSubmitting
  const dismissing = inFlight === 'dismiss'
  const missingRequired = hasMissingRequiredField(fields, values) || !viewReady
  const actionLabel = submitting ? submittingButtonLabel(card, run.status) : submitLabel
  const dismissLabel = ui?.dismissLabel?.trim() || 'Dismiss'
  const allowDismiss = !card.blocking
  const ViewOpen = view.Open
  const actions = (
    <CardActionButtons
      cardTitle={card.title}
      submitLabel={actionLabel}
      dismissLabel={dismissLabel}
      allowDismiss={allowDismiss}
      busy={busy}
      submitting={submitting}
      dismissing={dismissing}
      missingRequired={missingRequired}
      onSubmit={() => void submit()}
      onDismiss={dismiss}
    />
  )

  return (
    <CardDockReadyContext.Provider value={setViewReady}>
      <article
        {...cardArticleAttrs(card, view.id, busy)}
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
              {card.context ? <CardContext context={card.context} /> : null}
            </div>
          </div>
          {fields.length === 0 ? actions : null}
        </div>

        <ViewOpen {...cardViewProps} viewProps={viewProps} />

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
    </CardDockReadyContext.Provider>
  )
}

function SupervisorCardItem({
  run,
  card,
  ui,
  fields: rawFields,
  projectId,
  surface,
  compact,
  host,
  variant,
  framedGroup,
  inFlight,
  error,
  values,
  onFieldChange,
  onSubmit,
  onDismiss,
}: SupervisorCardItemProps) {
  const link = cardLinkPill(card)
  const fields = link
    ? rawFields.filter((field) => !(field.type === 'display' && field.href === link.href))
    : rawFields
  const busy = inFlight !== undefined || card.phase === 'submitting'
  const submitLabel = submitButtonLabel(card, run.status, ui)
  const { view, viewProps } = cardViewFor(card, ui, host)

  const baseViewProps: Omit<CardViewProps<unknown>, 'viewProps'> = {
    run,
    projectId,
    card,
    fields,
    values,
    setValue: onFieldChange,
    submit: (explicitValues) => onSubmit(fields, explicitValues),
    submitLabel,
    dismiss: onDismiss,
    busy,
    error,
    surface,
    compact,
    host,
  }

  const fallback = (
    <DockCardShell
      view={fieldsView as CardViewDefinition<unknown>}
      viewProps={{}}
      cardViewProps={baseViewProps}
      ui={ui}
      variant={variant}
      inFlight={inFlight}
      link={link}
    />
  )

  if (view.id === fieldsView.id) return fallback

  const ViewOpen = view.Open
  const rendered = view.frame === 'own' ? (
    <article
      {...cardArticleAttrs(card, view.id, busy)}
      className={cn('min-w-0', framedGroup && (surface === 'thread' ? 'md:p-2' : 'p-2'))}
    >
      <ViewOpen {...baseViewProps} viewProps={viewProps} />
    </article>
  ) : (
    <DockCardShell
      view={view}
      viewProps={viewProps}
      cardViewProps={baseViewProps}
      ui={ui}
      variant={variant}
      inFlight={inFlight}
      link={link}
    />
  )

  return (
    <CardViewErrorBoundary resetKey={`${card.id}:${view.id}`} fallback={fallback}>
      {rendered}
    </CardViewErrorBoundary>
  )
}

/**
 * Card context for views inside the shared dock shell (`frame: 'dock'`). On a phone a long
 * context shows three lines with a "Show more" row below it; expanded, the full Markdown shows
 * with a "Show less" row. The Markdown (its links render as buttons) never sits inside the button.
 */
function CardContext({ context }: { context: string }) {
  const desktop = useIsDesktop()
  const clamp = !desktop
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
