import { useCallback, useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react'
import { CheckIcon, CircleIcon, ExternalLinkIcon, Loader2Icon, SparklesIcon, XIcon } from 'lucide-react'
import type { ApiRun, CardField, CardUiDescriptor, SupervisorCard } from '@open-mercato/cezar-api-client'
import { toSupervisorCardSummary } from '@open-mercato/cezar-api-client/contract/cards'
import { useDismissRunCard, useSubmitRunCard } from '@/api/queries'
import {
  CardAttachments,
  CardDockReadyContext,
  CardViewErrorBoundary,
  StandaloneAskView,
  cardViewFor,
  fieldsView,
  resolveCardFields,
  type CardViewDefinition,
  type CardViewHost,
  type CardViewProps,
  type CardValueAuthor,
} from '@/components/card-views'
import { CardChangedNotice, useCardContentChange } from '@/components/card-views/card-changed-notice'
import type { EnginePick } from '@/components/engine-pills'
import { StackPanelSlot, StackStrip } from '@/components/needs-you-card-selector'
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
  cardFormValues,
  cardLinkPill,
  describeCardActionError,
  describeResumeRefusal,
  hasMissingRequiredField,
  initialCardValues,
  isCardChangedError,
  submitButtonLabel,
  submittingButtonLabel,
  type CardFieldEdit,
} from '@/lib/supervisor-cards'
import { useIsDesktop } from '@/lib/use-desktop'
import { useOverflowing } from '@/lib/use-overflowing'
import { cn } from '@/lib/utils'
import { useAnswerDraft } from '@/routes/task-thread/answer-draft'
import { decisionDraftKey, EMPTY_DECISION_DRAFT, useDecisionDraftStore } from '@/routes/needs-you/decision-drafts'
import { ActionHeader, ActionView, CardPullRequestChip } from '@/routes/task-thread/action-view'
import { Markdown } from '@/routes/task-thread/markdown'
import { TaskFileScope } from '@/routes/task-thread/task-file-scope'

/**
 * Supervisor Card dock rendered above the task-thread composer and in the task's Needs you tab
 * (`.ai/specs/2026-12-09-supervisor-card-views.md` §2–§3, Recorded Decisions D1–D5).
 *
 * Shows one compact strip (**Needs you · N**, one `PillTab` per card with a form, one **To do**
 * tab for `group: 'todo'` cards, and desktop barrier copy for 2+ blocking items) and at most one
 * open card panel at a time. Form drafts stay keyed by card id in the dock across tab switches.
 */
export interface SupervisorCardStackProps {
  run: ApiRun
  projectId?: string | undefined
  hostId?: string | undefined
  /** Surface-owned data (pinned ask, reply delivery, besideNeedsYou, secondary actions) for registered views. */
  host?: CardViewHost | undefined
}

interface RefusalNotice {
  id: string
  message: string
}

type CardShellVariant = 'blocking' | 'operator' | 'checklist' | 'default'

function stackClass(host: CardViewHost | undefined) {
  return cn(
    'flex min-w-0 flex-col',
    host?.needsYou && !host.besideNeedsYou ? 'h-full flex-1 gap-0' : 'gap-1.5',
    'min-h-0 flex-initial',
  )
}

function editedCardName(
  tab: DockTab,
  getValues: (card: SupervisorCard, fields: readonly CardField[]) => Record<string, unknown>,
): string | undefined {
  if (tab.kind !== 'card' || !tab.view.cardName) return undefined
  const fields = resolveCardFields(tab.card, tab.ui)
  return tab.view.cardName(tab.card, getValues(tab.card, fields))?.trim() || undefined
}

function namedDockTabs(
  tabs: readonly DockTab[],
  getValues: (card: SupervisorCard, fields: readonly CardField[]) => Record<string, unknown>,
): DockTab[] {
  // A view that names its card follows an edited name, so the tab and the heading agree. An
  // unedited name keeps the dock's label, which tells two cards with one name apart.
  return tabs.map((tab): DockTab => {
    const named = editedCardName(tab, getValues)
    if (!named || tab.kind !== 'card' || !tab.view.cardName) return tab
    const initial = tab.view.cardName(tab.card, initialCardValues(resolveCardFields(tab.card, tab.ui)))
    return named === initial ? tab : { ...tab, label: truncateDockLabel(named, TAB_LABEL_MAX_CHARS) }
  })
}

function resolveStackSelection(
  dockId: string,
  tabs: readonly DockTab[],
  dock: ReturnType<typeof useCardDockState>,
  host: CardViewHost | undefined,
) {
  const needsYou = Boolean(host?.needsYou)
  const effectiveActiveTab = needsYou ? (dock.activeTab ?? tabs[0]) : dock.activeTab
  const panelTab = needsYou ? effectiveActiveTab : dock.panelTab
  const panelDomId = panelTab !== undefined ? `${dockId}-panel` : undefined
  const hidesStrip = needsYou && !host?.besideNeedsYou && tabs.length <= 1
  const activeTabDomId = !hidesStrip && effectiveActiveTab ? `${dockId}-tab-${effectiveActiveTab.id}` : undefined
  const hideHeader = needsYou && tabs.length > 1
  const selectNeedsYouTab = (tab: DockTab) => {
    if (tab.id !== effectiveActiveTab?.id || host?.besideNeedsYou) dock.clickTab(tab)
  }
  return {
    effectiveActiveTabId: effectiveActiveTab?.id ?? null,
    activeTabId: dock.activeTab?.id ?? null,
    panelTab,
    panelDomId,
    activeTabDomId,
    hideHeader,
    selectNeedsYouTab,
  }
}

export function SupervisorCardStack({
  run,
  projectId,
  hostId,
  host,
}: SupervisorCardStackProps) {
  const dockId = useId()
  const compact = !useIsDesktop()
  const dock = useCardDockState(run, compact, host)
  const { totalItemCount, blockingCount } = dock.model
  const { engineDraftStore, notices, setNotices, getValues, renderCard } = useCardControls({
    run, projectId, hostId, compact, host, settleCard: dock.settleCard,
  })
  if (totalItemCount === 0 && notices.length === 0) return null

  const tabs = namedDockTabs(dock.model.tabs, getValues)
  const sel = resolveStackSelection(dockId, tabs, dock, host)
  const barrierText = barrierCounterLabel(blockingCount)
  const resolveTitle = (tab: DockTab) => editedCardName(tab, getValues)

  const panel = sel.panelTab !== undefined ? (
    <CardDockPanel
      panelDomId={sel.panelDomId!}
      activeTabDomId={sel.activeTabDomId}
      tab={sel.panelTab}
      run={run}
      projectId={projectId}
      compact={compact}
      host={host}
      hideHeader={sel.hideHeader}
      totalItemCount={totalItemCount}
      renderCard={renderCard}
    />
  ) : null

  return (
    <CardEngineDraftContext.Provider value={engineDraftStore}>
      <section
        data-slot="supervisor-card-stack"
        data-open-tab={sel.panelTab?.id}
        aria-label="Action items"
        className={stackClass(host)}
      >
        <CardResumeNotices
          notices={notices}
          onDismiss={(id) => setNotices((prev) => prev.filter((item) => item.id !== id))}
        />
        <StackStrip
          dockId={dockId}
          panelDomId={sel.panelDomId}
          tabs={tabs}
          activeTabId={sel.activeTabId}
          effectiveActiveTabId={sel.effectiveActiveTabId}
          totalItemCount={totalItemCount}
          barrierText={barrierText}
          host={host}
          resolveTitle={resolveTitle}
          onSelectDockTab={dock.clickTab}
          onSelectNeedsYouTab={sel.selectNeedsYouTab}
        />
        <StackPanelSlot
          host={host}
          dockId={dockId}
          panelDomId={sel.panelDomId}
          tabs={tabs}
          effectiveActiveTabId={sel.effectiveActiveTabId}
          barrierText={barrierText}
          resolveTitle={resolveTitle}
          onSelectNeedsYouTab={sel.selectNeedsYouTab}
          panel={panel}
        />
      </section>
    </CardEngineDraftContext.Provider>
  )
}

function withoutKey<T>(record: Record<string, T>, key: string): Record<string, T> {
  if (!(key in record)) return record
  const { [key]: _removed, ...rest } = record
  return rest
}

function inActionView(host: CardViewHost | undefined) {
  return Boolean(host?.needsYou || host?.inlineDecision)
}

function toastAnswer(view: CardViewDefinition<unknown>, answered: SupervisorCard) {
  const notice = view.submittedNotice?.(answered)
  if (notice) toast(notice)
}

/** Shared card forms and mutation policy. The caller owns selection and what follows a settle. */
export function useCardControls({
  run, projectId, hostId, compact, host, settleCard, onActionError,
}: SupervisorCardStackProps & {
  compact: boolean
  settleCard: (cardId: string) => void
  onActionError?: (error: unknown) => void
}) {
  const submitMutation = useSubmitRunCard(run.id, projectId, hostId)
  const dismissMutation = useDismissRunCard(run.id, projectId, hostId)
  const decisionDraftStore = useDecisionDraftStore()
  const [inFlight, setInFlight] = useState<Record<string, 'submit' | 'dismiss'>>({})
  const [errors, setErrors] = useState<Record<string, string>>({})
  const [changed, setChanged] = useState<Record<string, true>>({})
  const [edits, setEdits] = useState<Record<string, Record<string, CardFieldEdit>>>(() => {
    const next: Record<string, Record<string, CardFieldEdit>> = {}
    for (const card of run.cards ?? []) {
      const draft = decisionDraftStore.read(run.id, decisionDraftKey(projectId, run.id, card.id, card.updatedAt))
      if (Object.keys(draft.edits).length) next[card.id] = { ...draft.edits }
    }
    return next
  })
  const [enginePicks, setEnginePicks] = useState<Record<string, EnginePick>>(() => {
    const next: Record<string, EnginePick> = {}
    for (const card of run.cards ?? []) {
      const draft = decisionDraftStore.read(run.id, decisionDraftKey(projectId, run.id, card.id, card.updatedAt))
      Object.assign(next, draft.enginePicks)
    }
    return next
  })
  const [notices, setNotices] = useState<RefusalNotice[]>([])
  const activeRunIdRef = useRef(run.id)
  activeRunIdRef.current = run.id

  const draftKey = (card: SupervisorCard) => decisionDraftKey(projectId, run.id, card.id, card.updatedAt)
  const writeDraft = (card: SupervisorCard, update: (previous: import('@/routes/needs-you/decision-drafts').DecisionDraft) => import('@/routes/needs-you/decision-drafts').DecisionDraft) => {
    decisionDraftStore.write(run.id, draftKey(card), update)
  }
  const clearDraft = (card: SupervisorCard) => decisionDraftStore.drop(run.id, draftKey(card))

  useEffect(() => {
    setInFlight({})
    setErrors({})
    setChanged({})
    setNotices([])
  }, [run.id])

  const noteChanged = useCallback((cardId: string) => setChanged((prev) => ({ ...prev, [cardId]: true })), [])
  const clearChanged = useCallback((cardId: string) => setChanged((prev) => withoutKey(prev, cardId)), [])

  const setEnginePick = useCallback((key: string, next: EnginePick) => {
    const cardId = key.slice(0, key.indexOf(':'))
    const card = run.cards?.find(item => item.id === cardId)
    if (!card) return
    clearChanged(cardId)
    setEnginePicks((prev) => ({ ...prev, [key]: next }))
    writeDraft(card, previous => ({ ...previous, enginePicks: { ...previous.enginePicks, [key]: next } }))
  }, [clearChanged, run.cards])
  const engineDraftStore = useMemo(
    () => ({ picks: enginePicks, setPick: setEnginePick }),
    [enginePicks, setEnginePick],
  )

  const getValues = (card: SupervisorCard, fields: readonly CardField[]) => cardFormValues(fields, edits[card.id])
  const setFieldValue = (card: SupervisorCard, field: CardField, value: unknown, by: CardValueAuthor = 'person') => {
    // An engine field also reports what its pills resolved to; the person's own pick is `setEnginePick`.
    if (by === 'person' && field.type !== 'engine') clearChanged(card.id)
    const edit = { field, value }
    setEdits((prev) => ({
      ...prev,
      [card.id]: { ...prev[card.id], [field.id]: edit },
    }))
    writeDraft(card, previous => ({ ...previous, edits: { ...previous.edits, [field.id]: edit } }))
  }

  const clearInFlight = (cardId: string) => setInFlight((prev) => withoutKey(prev, cardId))
  const clearError = (cardId: string) => setErrors((prev) => withoutKey(prev, cardId))

  /** `card` is the card as it is drawn; `readUpdatedAt` says so when the person read an older one. */
  const handleSubmit = async (
    card: SupervisorCard,
    fields: readonly CardField[],
    explicitValues?: Record<string, unknown>,
    readUpdatedAt = card.updatedAt,
  ): Promise<string | undefined> => {
    if (inFlight[card.id] !== undefined || card.phase === 'submitting') {
      return 'This item is already being submitted.'
    }
    clearError(card.id)
    clearChanged(card.id)
    setInFlight((prev) => ({ ...prev, [card.id]: 'submit' }))
    const hasInteractive = fields.some((field) => field.type !== 'display')
    const values = explicitValues !== undefined
      ? explicitValues
      : hasInteractive
        ? getValues(card, fields)
        : undefined
    const originRunId = run.id
    try {
      const response = await submitMutation.mutateAsync({ cardId: card.id, updatedAt: readUpdatedAt, ...(values !== undefined ? { values } : {}) })
      if (activeRunIdRef.current !== originRunId) return undefined
      clearDraft(card)
      settleCard(card.id)
      toastAnswer(cardViewFor(card, run.cardUis?.[card.id], host).view, response.card)
      if (!response.resumed && response.resumeRefusal) {
        const message = describeResumeRefusal(response.resumeRefusal, card.title)
        if (inActionView(host)) toast(message)
        else setNotices((prev) => [...prev.filter((item) => item.id !== card.id), { id: card.id, message }])
      }
      return undefined
    } catch (error) {
      if (activeRunIdRef.current !== originRunId) return undefined
      onActionError?.(error)
      const message = describeCardActionError(error, 'submit')
      if (isCardChangedError(error)) noteChanged(card.id)
      else setErrors((prev) => ({ ...prev, [card.id]: message }))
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
      clearDraft(card)
      settleCard(card.id)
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
        hostId={hostId}
        compact={compact}
        host={host}
        variant={variant}
        inFlight={inFlight[card.id]}
        error={errors[card.id]}
        changed={changed[card.id] === true}
        onChanged={() => noteChanged(card.id)}
        onChangeSeen={() => clearChanged(card.id)}
        values={getValues(card, fields)}
        onFieldChange={(fieldId, value, by) => {
          const field = fields.find((entry) => entry.id === fieldId)
          if (field) setFieldValue(card, field, value, by)
        }}
        onSubmit={(nextFields, explicitValues) => handleSubmit(card, nextFields, explicitValues)}
        onDismiss={() => void handleDismiss(card)}
        onSettled={() => settleCard(card.id)}
      />
    )
  }

  return { engineDraftStore, notices, setNotices, getValues, renderCard, handleSubmit, errors, inFlight, changed, noteChanged }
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
  compact,
  host,
  hideHeader,
  totalItemCount,
  renderCard,
}: {
  panelDomId: string
  activeTabDomId: string | undefined
  tab: DockTab
  run: ApiRun
  projectId: string | undefined
  compact: boolean
  host: CardViewHost | undefined
  hideHeader: boolean
  totalItemCount: number
  renderCard: (card: SupervisorCard, variant: CardShellVariant) => React.ReactNode
}) {
  const body = tab.kind === 'standalone-ask' && host !== undefined ? (
    <StandaloneAskView
      run={run}
      projectId={projectId}
      ask={tab.ask}
      host={host}
      compact={compact}
      onAnswered={totalItemCount <= 1 ? host.onAnswered : undefined}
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
  const panelClass = cn(
    'flex min-w-0 flex-col',
    host?.needsYou && 'min-h-0 flex-1',
    !host?.needsYou && !panelScrollsItself(tab) && 'min-h-0 flex-1 max-h-[min(60dvh,28rem)] overflow-y-auto md:max-h-[min(64dvh,34rem)]',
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
        <ActionView tab={tab} runId={run.id} linkedCardId={host.needsYou.cardId} ask={host.ask} hideHeader={hideHeader}>
          {body}
        </ActionView>
      ) : body}
    </div>
  )
}

/** The tab's view owns its scroll (`frame: 'own'`, or a standalone ask). */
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
  hostId: string | undefined
  compact: boolean
  host: CardViewHost | undefined
  variant: CardShellVariant
  inFlight: 'submit' | 'dismiss' | undefined
  error: string | undefined
  /** The agent replaced the content after this card was drawn, and the person has not acted on it yet. */
  changed: boolean
  onChanged: () => void
  /** The person edited an answer or left the card, so the notice goes. */
  onChangeSeen: () => void
  values: Record<string, unknown>
  onFieldChange: CardViewProps['setValue']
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

/** Fields and attachments stand below the title line, and the card's buttons follow them. */
function hasContentBelowTitle({ card, fields }: Pick<CardViewProps<unknown>, 'card' | 'fields'>): boolean {
  return fields.length > 0 || Boolean(card.attachments?.length)
}

/** The title line and the context above a view. The action view draws both itself, except for a checklist item's. */
function CardShellHead({ view, cardViewProps, variant, busy, link, actions, drawContext }: {
  view: CardViewDefinition<unknown>
  cardViewProps: Omit<CardViewProps<unknown>, 'viewProps'>
  variant: CardShellVariant
  busy: boolean
  link: { href: string; label: string } | undefined
  /** The buttons, when they stand beside the title. */
  actions: ReactNode
  drawContext: boolean
}) {
  const { card, values, host } = cardViewProps
  const context = drawContext ? card.context : undefined
  if (inActionView(host)) {
    return (
      <>
        {variant === 'checklist' ? <ActionHeader card={card} /> : null}
        {context ? <div data-slot="card-context"><Markdown breaks sentAt={card.createdAt}>{context}</Markdown></div> : null}
      </>
    )
  }
  const { pr } = toSupervisorCardSummary(card)
  return (
    <div className="flex min-w-0 flex-wrap items-start justify-between gap-2">
      <div className="flex min-w-[min(12rem,100%)] flex-1 items-start gap-2">
        <CardLeadingGlyph variant={variant} busy={busy} />
        <div className="flex min-w-0 flex-1 flex-col gap-1">
          <div className="flex min-w-0 flex-wrap items-center gap-1.5">
            <CardVariantBadge variant={variant} blocking={card.blocking} />
            <h3 className="min-w-0 text-[13px] leading-snug font-medium break-words text-foreground">
              {view.cardName?.(card, values) ?? card.title}
            </h3>
            {pr ? <CardPullRequestChip title={card.title} pr={pr} /> : <CardLinkPill link={link} />}
          </div>
          {context ? <CardContext context={context} sentAt={card.createdAt} /> : null}
        </div>
      </div>
      {actions}
    </div>
  )
}

function DockCardShell({
  view,
  viewProps,
  cardViewProps,
  ui,
  variant,
  inFlight,
  link,
  changed,
  replacesContentView = false,
}: {
  view: CardViewDefinition<unknown>
  viewProps: unknown
  cardViewProps: Omit<CardViewProps<unknown>, 'viewProps'>
  ui: CardUiDescriptor | undefined
  variant: CardShellVariant
  inFlight: 'submit' | 'dismiss' | undefined
  link: { href: string; label: string } | undefined
  changed: boolean
  /** This view stands in for a failed one that draws the context itself, so the action view did not draw it. */
  replacesContentView?: boolean
}) {
  const [viewReady, setViewReady] = useState(
    () => !cardViewProps.fields.some((field) => field.type === 'engine'),
  )
  const { run, card, fields, values, busy, error, submit, submitLabel, dismiss } = cardViewProps
  const actionView = inActionView(cardViewProps.host)
  const serverSubmitting = card.phase === 'submitting'
  const submitting = inFlight === 'submit' || serverSubmitting
  const dismissing = inFlight === 'dismiss'
  const missingRequired = hasMissingRequiredField(fields, values) || !viewReady
  const actionLabel = submitting ? submittingButtonLabel(card, run.status) : submitLabel
  const dismissLabel = ui?.dismissLabel?.trim() || 'Dismiss'
  const allowDismiss = !card.blocking
  const ViewOpen = view.Open
  const actionsBelow = actionView || view.drawsContent || hasContentBelowTitle(cardViewProps)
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
      <TaskFileScope runId={run.id} projectId={cardViewProps.projectId}>
      <article
        {...cardArticleAttrs(card, view.id, busy)}
        className="flex min-w-0 flex-col gap-2 px-3 py-2.5"
      >
        <CardShellHead view={view} cardViewProps={cardViewProps} variant={variant} busy={submitting} link={link}
          actions={actionsBelow ? null : actions} drawContext={!view.drawsContent && (!actionView || replacesContentView || variant === 'checklist')} />

        {view.drawsContent ? null : <CardAttachments attachments={card.attachments} runId={run.id} projectId={cardViewProps.projectId} />}
        <ViewOpen {...cardViewProps} viewProps={viewProps} />

        {actionsBelow ? (
          <div
            data-slot="card-actions"
            className={cn(
              'flex flex-wrap items-center justify-end gap-2',
              !actionView && 'sticky bottom-0 -mx-3 -mb-2.5 rounded-b-xl bg-card px-3 py-2 max-md:border-t max-md:border-border',
            )}
          >
            <CardChangedNotice shown={changed} className="w-full" />
            {actions}
          </div>
        ) : <CardChangedNotice shown={changed} />}

        {error ? (
          <p data-slot="card-error" role="alert" className="text-xs leading-snug break-words text-semantic-red">
            {error}
          </p>
        ) : null}
      </article>
      </TaskFileScope>
    </CardDockReadyContext.Provider>
  )
}

/** Calls `onEdit` when the person edits the card's question answer, and when the card leaves the screen. */
function useAnswerEdit(runId: string, cardId: string, onEdit: () => void) {
  const { draft } = useAnswerDraft(runId, cardId)
  const latest = useRef(onEdit)
  latest.current = onEdit
  useEffect(() => () => latest.current(), [draft])
}

function SupervisorCardItem({
  run,
  card,
  ui,
  fields: rawFields,
  projectId,
  hostId,
  compact,
  host,
  variant,
  inFlight,
  error,
  changed,
  onChanged,
  onChangeSeen,
  values,
  onFieldChange,
  onSubmit,
  onDismiss,
  onSettled,
}: SupervisorCardItemProps) {
  useCardContentChange(card.updatedAt, onChanged)
  useAnswerEdit(run.id, card.id, onChangeSeen)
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
    hostId,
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
      changed={changed}
      replacesContentView={view.drawsContent === true}
    />
  )

  if (view.id === fieldsView.id) return fallback

  const ViewOpen = view.Open
  const rendered = view.frame === 'own' ? (
    <article
      {...cardArticleAttrs(card, view.id, busy)}
      className="min-w-0"
    >
      {/* Above the options: one tap on an option can send the answer. */}
      <CardChangedNotice shown={changed} className="px-1 pb-1.5" />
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
      changed={changed}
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
function CardContext({ context, sentAt }: { context: string; sentAt?: string | undefined }) {
  const desktop = useIsDesktop()
  const clamp = !desktop
  const [expanded, setExpanded] = useState(false)
  const clampedRef = useRef<HTMLDivElement>(null)
  const overflowing = useOverflowing(clampedRef, clamp && !expanded, context)

  const textClass = 'min-w-0 text-xs leading-relaxed break-words text-muted-foreground'
  if (!clamp) {
    return <div data-slot="card-context" className={textClass}><Markdown breaks sentAt={sentAt}>{context}</Markdown></div>
  }
  return (
    <div data-slot="card-context" data-expanded={expanded || undefined} className={cn('flex shrink-0 flex-col', textClass)}>
      <div ref={clampedRef} className={cn(!expanded && 'line-clamp-3 [&_p]:inline')}>
        <Markdown breaks sentAt={sentAt}>{context}</Markdown>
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
