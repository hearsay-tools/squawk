import { type KeyboardEvent, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { CheckIcon, CircleIcon, ExternalLinkIcon, Loader2Icon, ShieldAlertIcon, SparklesIcon, XIcon } from 'lucide-react'
import type { ApiRun, CardField, CardUiDescriptor, SupervisorCard } from '@open-mercato/cezar-api-client'
import { toSupervisorCardSummary } from '@open-mercato/cezar-api-client/contract/cards'
import { useDismissRunCard, useSubmitRunCard } from '@/api/queries'
import {
  CardDockReadyContext,
  CardViewErrorBoundary,
  StandaloneAskView,
  cardViewFor,
  fieldsView,
  resolveCardFields,
  type CardViewDefinition,
  type CardViewHost,
  type CardViewProps,
} from '@/components/card-views'
import type { EnginePick } from '@/components/engine-pills'
import { PillTab } from '@/components/pill-tab'
import { StatusDot } from '@/components/status-dot'
import { CardEngineDraftContext } from '@/components/supervisor-card-fields'
import { Button } from '@/components/ui/button'
import { DisclosureButton } from '@/components/ui/disclosure'
import { toast } from '@/components/ui/toaster'
import {
  TAB_LABEL_MAX_CHARS,
  truncateDockLabel,
  useCardDockState,
  type DockCardTab,
  type DockTab,
} from '@/lib/card-dock-state'
import {
  barrierCounterLabel,
  cardLinkPill,
  describeCardActionError,
  describeResumeRefusal,
  hasMissingRequiredField,
  initialCardValues,
  submitButtonLabel,
  submittingButtonLabel,
} from '@/lib/supervisor-cards'
import { useIsDesktop } from '@/lib/use-desktop'
import { cn } from '@/lib/utils'
import { ActionHeader, ActionView, CardPullRequestChip } from '@/routes/task-thread/action-view'
import { NeedsYouPanePortal } from '@/routes/task-thread/needs-you-pane'
import { Markdown } from '@/routes/task-thread/markdown'

/**
 * Supervisor Card dock rendered above the task-thread composer and inside the Activity triage
 * drawer (`.ai/specs/2026-12-09-supervisor-card-views.md` §2–§3, Recorded Decisions D1–D5).
 *
 * Shows one compact strip (**Needs you · N**, one `PillTab` per card with a form, one **To do**
 * tab for `group: 'todo'` cards, and desktop barrier copy for 2+ blocking items) and at most one
 * open card panel at a time. Form drafts stay keyed by card id in the dock across tab switches.
 */
export interface SupervisorCardStackProps {
  run: ApiRun
  projectId?: string | undefined
  hostId?: string | undefined
  surface?: 'thread' | 'drawer'
  /** Surface-owned data (pinned ask, reply delivery, besideNeedsYou, secondary actions) for registered views. */
  host?: CardViewHost | undefined
  /** Fired after the last open card settles cleanly without a resume refusal. */
  onAllResolved?: (() => void) | undefined
}

interface RefusalNotice {
  id: string
  message: string
}

type CardShellVariant = 'blocking' | 'operator' | 'checklist' | 'default'

function stackClass(surface: 'thread' | 'drawer', host: CardViewHost | undefined, panelTab: DockTab | undefined) {
  return cn(
    'flex min-w-0 flex-col gap-1.5',
    surface === 'thread' && 'min-h-0 flex-initial',
    host?.needsYou && !host.besideNeedsYou && 'h-full flex-1 [&>[data-slot=card-dock-strip]]:px-3 [&>[data-slot=card-dock-strip]]:py-2',
    surface === 'drawer' && panelTab !== undefined && panelScrollsItself(panelTab) && 'min-h-0 flex-1',
  )
}

export function SupervisorCardStack({
  run,
  projectId,
  hostId,
  surface = 'thread',
  host,
  onAllResolved,
}: SupervisorCardStackProps) {
  const dockId = useId()
  const compact = !useIsDesktop()
  const dock = useCardDockState(run, surface, compact, host)
  const { totalItemCount, blockingCount } = dock.model
  const { engineDraftStore, notices, setNotices, getValues, renderCard } = useCardControls({
    run, projectId, hostId, surface, compact, host, settleCard: dock.settleCard,
    onAllResolved: totalItemCount <= 1 ? onAllResolved : undefined,
  })
  if (totalItemCount === 0 && notices.length === 0) return null

  // A view that names its card follows an edited name, so the tab and the heading agree. An
  // unedited name keeps the dock's label, which tells two cards with one name apart.
  const tabs = dock.model.tabs.map((tab): DockTab => {
    if (tab.kind !== 'card' || !tab.view.cardName) return tab
    const fields = resolveCardFields(tab.card, tab.ui)
    const named = tab.view.cardName(tab.card, getValues(tab.card, fields))
    if (!named || named === tab.view.cardName(tab.card, initialCardValues(fields))) return tab
    return { ...tab, label: truncateDockLabel(named, TAB_LABEL_MAX_CHARS) }
  })

  const panelTab = host?.needsYou ? dock.activeTab : dock.panelTab
  const panelDomId = `${dockId}-panel`
  const activeTabDomId = dock.activeTab ? `${dockId}-tab-${dock.activeTab.id}` : undefined
  const barrierText = barrierCounterLabel(blockingCount)

  const panel = panelTab !== undefined ? (
    <CardDockPanel
      panelDomId={panelDomId}
      activeTabDomId={activeTabDomId}
      tab={panelTab}
      run={run}
      projectId={projectId}
      surface={surface}
      compact={compact}
      host={host}
      totalItemCount={totalItemCount}
      onAllResolved={onAllResolved}
      renderCard={renderCard}
    />
  ) : null

  return (
    <CardEngineDraftContext.Provider value={engineDraftStore}>
      <section
        data-slot="supervisor-card-stack"
        data-surface={surface}
        data-open-tab={dock.panelTab?.id}
        aria-label="Action items"
        className={stackClass(surface, host, panelTab)}
      >
        <CardResumeNotices
          notices={notices}
          onDismiss={(id) => setNotices((prev) => prev.filter((item) => item.id !== id))}
        />

        {tabs.length > 0 ? (
          <CardDockStrip
            dockId={dockId}
            panelDomId={panelTab !== undefined ? panelDomId : undefined}
            tabs={tabs}
            activeTabId={dock.activeTab?.id ?? null}
            totalItemCount={totalItemCount}
            barrierText={barrierText}
            onSelectTab={dock.clickTab}
          />
        ) : null}

        {host?.besideNeedsYou ? <NeedsYouPanePortal>{panel}</NeedsYouPanePortal> : panel}
      </section>
    </CardEngineDraftContext.Provider>
  )
}

function inActionView(host: CardViewHost | undefined) {
  return Boolean(host?.needsYou || host?.inlineDecision)
}

/** Shared card forms and mutation policy. The caller owns selection and what follows a settle. */
export function useCardControls({
  run, projectId, hostId, surface = 'thread', compact, host, settleCard, onAllResolved, onActionError,
}: SupervisorCardStackProps & {
  compact: boolean
  settleCard: (cardId: string) => void
  onActionError?: (error: unknown) => void
}) {
  const submitMutation = useSubmitRunCard(run.id, projectId, hostId)
  const dismissMutation = useDismissRunCard(run.id, projectId, hostId)
  const [inFlight, setInFlight] = useState<Record<string, 'submit' | 'dismiss'>>({})
  const [errors, setErrors] = useState<Record<string, string>>({})
  const [formValues, setFormValues] = useState<Record<string, Record<string, unknown>>>({})
  const [enginePicks, setEnginePicks] = useState<Record<string, EnginePick>>({})
  const [notices, setNotices] = useState<RefusalNotice[]>([])
  const activeRunIdRef = useRef(run.id)
  activeRunIdRef.current = run.id

  useEffect(() => {
    setInFlight({})
    setErrors({})
    setFormValues({})
    setEnginePicks({})
    setNotices([])
  }, [run.id])

  const setEnginePick = useCallback((key: string, next: EnginePick) => {
    setEnginePicks((prev) => ({ ...prev, [key]: next }))
  }, [])
  const engineDraftStore = useMemo(
    () => ({ picks: enginePicks, setPick: setEnginePick }),
    [enginePicks, setEnginePick],
  )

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
    const originRunId = run.id
    try {
      const response = await submitMutation.mutateAsync({ cardId: card.id, values })
      if (activeRunIdRef.current !== originRunId) return undefined
      settleCard(card.id)
      if (!response.resumed && response.resumeRefusal) {
        const message = describeResumeRefusal(response.resumeRefusal, card.title)
        if (!inActionView(host)) setNotices((prev) => [...prev.filter((item) => item.id !== card.id), { id: card.id, message }])
        if (surface === 'drawer' || inActionView(host)) toast(message)
      } else {
        onAllResolved?.()
      }
      return undefined
    } catch (error) {
      if (activeRunIdRef.current !== originRunId) return undefined
      onActionError?.(error)
      const message = describeCardActionError(error, 'submit')
      setErrors((prev) => ({ ...prev, [card.id]: message }))
      return message
    } finally {
      if (activeRunIdRef.current === originRunId) clearInFlight(card.id)
    }
  }

  const handleDismiss = async (card: SupervisorCard) => {
    if (card.blocking || inFlight[card.id] !== undefined || card.phase === 'submitting') return
    clearError(card.id)
    setInFlight((prev) => ({ ...prev, [card.id]: 'dismiss' }))
    const originRunId = run.id
    try {
      await dismissMutation.mutateAsync(card.id)
      if (activeRunIdRef.current !== originRunId) return
      settleCard(card.id)
      onAllResolved?.()
    } catch (error) {
      if (activeRunIdRef.current !== originRunId) return
      onActionError?.(error)
      setErrors((prev) => ({ ...prev, [card.id]: describeCardActionError(error, 'dismiss') }))
    } finally {
      if (activeRunIdRef.current === originRunId) clearInFlight(card.id)
    }
  }

  const renderCard = (card: SupervisorCard, variant: CardShellVariant) => {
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
        inFlight={inFlight[card.id]}
        error={errors[card.id]}
        values={getValues(card, fields)}
        onFieldChange={(fieldId, value) => setFieldValue(card, fieldId, value)}
        onSubmit={(nextFields, explicitValues) => handleSubmit(card, nextFields, explicitValues)}
        onDismiss={() => void handleDismiss(card)}
        onSettled={() => {
          settleCard(card.id)
          onAllResolved?.()
        }}
      />
    )
  }

  return { engineDraftStore, notices, setNotices, getValues, renderCard, handleSubmit, errors, inFlight }
}

function CardDockStrip({
  dockId,
  panelDomId,
  tabs,
  activeTabId,
  totalItemCount,
  barrierText,
  onSelectTab,
}: {
  dockId: string
  panelDomId: string | undefined
  tabs: readonly DockTab[]
  activeTabId: string | null
  totalItemCount: number
  barrierText: string | undefined
  onSelectTab: (tab: DockTab) => void
}) {
  const tabRefs = useRef<Array<HTMLButtonElement | null>>([])

  const handleKeyDown = (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
    let nextIndex: number | undefined
    if (event.key === 'ArrowRight') nextIndex = (index + 1) % tabs.length
    else if (event.key === 'ArrowLeft') nextIndex = (index - 1 + tabs.length) % tabs.length
    else if (event.key === 'Home') nextIndex = 0
    else if (event.key === 'End') nextIndex = tabs.length - 1
    if (nextIndex === undefined) return
    event.preventDefault()
    tabRefs.current[nextIndex]?.focus()
  }

  return (
    <div
      data-slot="card-dock-strip"
      className="flex min-w-0 shrink-0 flex-nowrap items-center gap-x-2 gap-y-1.5 md:flex-wrap"
    >
      <span
        data-slot="card-dock-heading"
        className="shrink-0 text-xs font-semibold whitespace-nowrap text-foreground tabular-nums"
      >
        Needs you · {totalItemCount}
      </span>

      <div
        role="tablist"
        aria-label="Needs you"
        data-slot="card-dock-tablist"
        className="-m-0.5 flex min-w-0 flex-1 flex-nowrap items-center gap-1.5 overflow-x-auto p-0.5 [scrollbar-width:none] md:flex-initial md:flex-wrap md:overflow-visible [&::-webkit-scrollbar]:hidden"
      >
        {tabs.map((tab, index) => {
          const isActive = activeTabId === tab.id
          const tabIndex = isActive || (activeTabId === null && index === 0) ? 0 : -1
          return (
            <PillTab
              key={tab.id}
              ref={(node) => {
                tabRefs.current[index] = node
              }}
              id={`${dockId}-tab-${tab.id}`}
              role="tab"
              aria-selected={isActive}
              aria-controls={isActive ? panelDomId : undefined}
              tabIndex={tabIndex}
              active={isActive}
              surface="filled"
              data-slot="card-dock-tab"
              data-tab-id={tab.id}
              data-blocking={tab.blocking ? 'true' : undefined}
              onClick={() => onSelectTab(tab)}
              onKeyDown={(event) => handleKeyDown(event, index)}
            >
              {tab.blocking ? (
                <StatusDot tone="pending" aria-hidden="true" data-slot="card-dock-dot" />
              ) : null}
              <span className="max-w-[180px] truncate">{tab.label}</span>
              {tab.kind === 'todo' ? (
                <span
                  data-slot="card-dock-count"
                  className="text-xs font-semibold text-muted-foreground tabular-nums"
                >
                  {tab.count}
                </span>
              ) : null}
              {tab.blocking ? <span className="sr-only"> (required)</span> : null}
            </PillTab>
          )
        })}
      </div>

      {barrierText ? (
        <span
          data-slot="card-dock-barrier"
          className="ms-auto hidden shrink-0 items-center gap-1.5 text-xs font-medium whitespace-nowrap text-semantic-amber md:inline-flex"
        >
          <ShieldAlertIcon aria-hidden="true" className="size-3.5 shrink-0" />
          <span>{barrierText}</span>
        </span>
      ) : null}
    </div>
  )
}

function cardBorderClass(card: SupervisorCard): string {
  if (card.blocking) return 'border-pending/45'
  if (card.authority === 'operator') return 'border-accent-strong/35'
  return 'border-border'
}

function cardVariantOf(card: SupervisorCard): CardShellVariant {
  if (card.blocking) return 'blocking'
  if (card.authority === 'operator') return 'operator'
  return 'default'
}

function CardDockPanel({
  panelDomId,
  activeTabDomId,
  tab,
  run,
  projectId,
  surface,
  compact,
  host,
  totalItemCount,
  onAllResolved,
  renderCard,
}: {
  panelDomId: string
  activeTabDomId: string | undefined
  tab: DockTab
  run: ApiRun
  projectId: string | undefined
  surface: 'thread' | 'drawer'
  compact: boolean
  host: CardViewHost | undefined
  totalItemCount: number
  onAllResolved: (() => void) | undefined
  renderCard: (card: SupervisorCard, variant: CardShellVariant) => React.ReactNode
}) {
  const body = tab.kind === 'standalone-ask' && host !== undefined ? (
    <StandaloneAskView
      run={run}
      projectId={projectId}
      ask={tab.ask}
      host={host}
      surface={surface}
      compact={compact}
      onAnswered={totalItemCount <= 1 ? (host.onAnswered ?? onAllResolved) : undefined}
    />
  ) : tab.kind === 'todo' ? (
    <div
      data-slot="card-dock-todo"
      className="flex shrink-0 flex-col divide-y divide-border overflow-clip rounded-xl border border-border bg-card"
    >
      {tab.cards.map((entry) => renderCard(entry.card, 'checklist'))}
    </div>
  ) : tab.kind === 'card' ? (
    <SingleCardPanel tab={tab} renderCard={renderCard} />
  ) : null
  const selfScrolling = panelScrollsItself(tab)
  const panelClass = cn(
    'flex min-w-0 flex-col',
    host?.needsYou && 'min-h-0 flex-1',
    surface === 'thread' && !host?.needsYou && !selfScrolling && 'min-h-0 flex-1 max-h-[min(60dvh,28rem)] overflow-y-auto md:max-h-[min(64dvh,34rem)]',
    surface === 'drawer' && selfScrolling && 'min-h-0 flex-1',
  )

  return (
    <div
      id={panelDomId}
      role="tabpanel"
      tabIndex={host?.needsYou ? -1 : undefined}
      aria-labelledby={activeTabDomId}
      data-slot="card-dock-panel"
      data-tab-id={tab.id}
      className={panelClass}
    >
      {host?.needsYou ? (
        <ActionView tab={tab} runId={run.id} linkedCardId={host.needsYou.cardId} ask={host.ask}>
          {body}
        </ActionView>
      ) : body}
    </div>
  )
}

/** The tab's view owns its scroll (`frame: 'own'`, or a standalone ask). In the drawer such a panel
 *  fills the drawer's height, so the Question view pins its card under a scrolling context. */
function panelScrollsItself(tab: DockTab): boolean {
  return tab.kind === 'standalone-ask' || (tab.kind === 'card' && tab.view.frame === 'own')
}

export function SingleCardPanel({
  tab,
  renderCard,
}: {
  tab: DockCardTab
  renderCard: (card: SupervisorCard, variant: CardShellVariant) => React.ReactNode
}) {
  const variant = cardVariantOf(tab.card)
  if (tab.view.frame === 'own') {
    return <>{renderCard(tab.card, variant)}</>
  }
  return (
    <div className={cn('shrink-0 overflow-clip rounded-xl border bg-card', cardBorderClass(tab.card))}>
      {renderCard(tab.card, variant)}
    </div>
  )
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

interface SupervisorCardItemProps {
  run: ApiRun
  card: SupervisorCard
  ui?: CardUiDescriptor | undefined
  fields: readonly CardField[]
  projectId: string | undefined
  surface: 'thread' | 'drawer'
  compact: boolean
  host: CardViewHost | undefined
  variant: CardShellVariant
  inFlight: 'submit' | 'dismiss' | undefined
  error: string | undefined
  values: Record<string, unknown>
  onFieldChange: (fieldId: string, value: unknown) => void
  onSubmit: (fields: readonly CardField[], explicitValues?: Record<string, unknown>) => Promise<string | undefined>
  onDismiss: () => void
  onSettled: () => void
}

function CardVariantBadge({ variant, blocking }: { variant: CardShellVariant; blocking: boolean }) {
  if (blocking || variant === 'blocking') {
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
  variant: CardShellVariant
  inFlight: 'submit' | 'dismiss' | undefined
  link: { href: string; label: string } | undefined
}) {
  const [viewReady, setViewReady] = useState(
    () => !cardViewProps.fields.some((field) => field.type === 'engine'),
  )
  const { run, card, fields, values, busy, error, submit, submitLabel, dismiss } = cardViewProps
  const actionView = inActionView(cardViewProps.host)
  const { pr } = toSupervisorCardSummary(card)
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
        className="flex min-w-0 flex-col gap-2 px-3 py-2.5"
      >
        {actionView ? variant === 'checklist' && (
          <>
            <ActionHeader card={card} />
            {card.context ? <div data-slot="card-context"><Markdown breaks>{card.context}</Markdown></div> : null}
          </>
        ) : (
          <div className="flex min-w-0 flex-wrap items-start justify-between gap-2">
            <div className="flex min-w-[min(12rem,100%)] flex-1 items-start gap-2">
              <CardLeadingGlyph variant={variant} busy={submitting} />
              <div className="flex min-w-0 flex-1 flex-col gap-1">
                <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                  <CardVariantBadge variant={variant} blocking={card.blocking} />
                  <h3 className="min-w-0 text-[13px] leading-snug font-medium break-words text-foreground">
                    {view.cardName?.(card, values) ?? card.title}
                  </h3>
                  {pr ? <CardPullRequestChip title={card.title} pr={pr} /> : <CardLinkPill link={link} />}
                </div>
                {card.context ? <CardContext context={card.context} /> : null}
              </div>
            </div>
            {fields.length === 0 ? actions : null}
          </div>
        )}

        <ViewOpen {...cardViewProps} viewProps={viewProps} />

        {actionView || fields.length > 0 ? (
          <div
            data-slot="card-actions"
            className={cn(
              'flex flex-wrap items-center justify-end gap-2',
              !actionView && 'sticky bottom-0 -mx-3 -mb-2.5 rounded-b-xl bg-card px-3 py-2 max-md:border-t max-md:border-border',
            )}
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
  inFlight,
  error,
  values,
  onFieldChange,
  onSubmit,
  onDismiss,
  onSettled,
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
    advancedLabel: ui?.advancedLabel,
    values,
    setValue: onFieldChange,
    submit: (explicitValues) => onSubmit(fields, explicitValues),
    submitLabel,
    dismiss: onDismiss,
    onSettled,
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
      className={cn('min-w-0', surface === 'drawer' && 'flex min-h-0 flex-1 flex-col')}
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

function CardLeadingGlyph({ variant, busy }: { variant: CardShellVariant; busy: boolean }) {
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
    <div className="ms-auto flex shrink-0 flex-wrap items-center gap-2">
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
