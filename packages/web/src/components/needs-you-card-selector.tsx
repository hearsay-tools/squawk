import { type KeyboardEvent, type ReactNode, useRef } from 'react'
import { ShieldAlertIcon } from 'lucide-react'
import type { CardViewHost } from '@/components/card-views'
import { RelativeTime } from '@/components/data-primitives'
import { PillTab } from '@/components/pill-tab'
import { StatusDot } from '@/components/status-dot'
import type { DockTab } from '@/lib/card-dock-state'
import { cardKindLabel } from '@/lib/supervisor-cards'
import { cn } from '@/lib/utils'
import { NeedsYouPanePortal } from '@/routes/task-thread/needs-you-pane'
import type { ThreadAsk } from '@/routes/task-thread/thread-state'

export interface NeedsYouCardSelectorProps {
  dockId: string
  panelDomId: string | undefined
  tabs: readonly DockTab[]
  activeTabId: string | null
  barrierText: string | undefined
  ask?: ThreadAsk | undefined
  stripSlot?: 'card-dock-strip' | 'needs-you-selector'
  resolveTitle?: ((tab: DockTab) => string | undefined) | undefined
  onSelectTab: (tab: DockTab) => void
}

function defaultTabTitle(tab: DockTab): string {
  if (tab.kind === 'card') return tab.card.title
  if (tab.kind === 'standalone-ask') {
    const first = tab.ask.questions[0]
    return first?.header || first?.question || tab.label
  }
  return tab.cards[0]?.card.title || tab.label
}

function tabKindText(tab: DockTab): string {
  if (tab.kind === 'card') return cardKindLabel(tab.card.kind)
  if (tab.kind === 'standalone-ask') return 'Question'
  return tab.count > 1 ? `To do · ${tab.count}` : 'To do'
}

function tabCreatedAt(tab: DockTab, ask: ThreadAsk | undefined): string | undefined {
  if (tab.kind === 'card') return tab.card.createdAt
  if (tab.kind === 'standalone-ask') {
    return (ask?.id === tab.ask.id ? ask.ts : undefined) ?? tab.ask.ts
  }
  return tab.cards[0]?.card.createdAt
}

function useTablistNavigation(count: number) {
  const tabRefs = useRef<Array<HTMLButtonElement | null>>([])
  const handleKeyDown = (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
    let nextIndex: number | undefined
    if (event.key === 'ArrowRight') nextIndex = (index + 1) % count
    else if (event.key === 'ArrowLeft') nextIndex = (index - 1 + count) % count
    else if (event.key === 'Home') nextIndex = 0
    else if (event.key === 'End') nextIndex = count - 1
    if (nextIndex === undefined) return
    event.preventDefault()
    tabRefs.current[nextIndex]?.focus()
  }
  return { tabRefs, handleKeyDown }
}

/**
 * Horizontal row of compact, title-first selectable cards for the Task Needs you tab and side pane
 * when 2+ decision items are open. Aligned to `--measure` so its edges line up with `ActionView`.
 */
export function NeedsYouCardSelector({
  dockId,
  panelDomId,
  tabs,
  activeTabId,
  barrierText,
  ask,
  stripSlot = 'card-dock-strip',
  resolveTitle,
  onSelectTab,
}: NeedsYouCardSelectorProps) {
  const { tabRefs, handleKeyDown } = useTablistNavigation(tabs.length)

  return (
    <div
      data-slot={stripSlot}
      className="mx-auto flex w-full max-w-[var(--measure)] shrink-0 flex-col gap-2 px-3.5 pt-3.5 pb-1 md:px-6 md:pt-4"
    >
      <div
        role="tablist"
        aria-label="Needs you"
        data-slot="card-dock-tablist"
        className="-mx-0.5 flex min-w-0 flex-nowrap items-stretch gap-2.5 overflow-x-auto overscroll-x-contain p-0.5 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
      >
        {tabs.map((tab, index) => {
          const isActive = activeTabId === tab.id
          const tabIndex = isActive || (activeTabId === null && index === 0) ? 0 : -1
          const title = resolveTitle?.(tab) || defaultTabTitle(tab)
          const kindText = tabKindText(tab)
          const createdAt = tabCreatedAt(tab, ask)
          return (
            <button
              key={tab.id}
              ref={(node) => {
                tabRefs.current[index] = node
              }}
              id={`${dockId}-tab-${tab.id}`}
              type="button"
              role="tab"
              aria-selected={isActive}
              aria-controls={isActive ? panelDomId : undefined}
              tabIndex={tabIndex}
              data-slot="card-dock-tab"
              data-tab-id={tab.id}
              data-active={isActive ? 'true' : undefined}
              data-blocking={tab.blocking ? 'true' : undefined}
              onClick={() => onSelectTab(tab)}
              onKeyDown={(event) => handleKeyDown(event, index)}
              className={cn(
                'flex min-h-tap w-[250px] shrink-0 flex-col justify-between gap-1.5 rounded-xl border px-3.5 py-2.5 text-start transition-[background-color,border-color,color] focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-ring active:opacity-85 md:min-w-[200px] md:flex-1',
                isActive
                  ? 'border-accent-strong bg-accent-strong/10 text-foreground'
                  : 'border-border bg-card text-foreground pointer-hover:border-accent-strong/50',
              )}
            >
              <span
                data-slot="selector-card-title"
                className="block w-full min-w-0 truncate text-[13.5px] leading-snug font-semibold text-foreground"
              >
                {title}
              </span>
              <span className="flex w-full min-w-0 items-center gap-1.5 text-xs text-muted-foreground">
                <span className="min-w-0 truncate">{kindText}</span>
                {tab.blocking ? (
                  <span className="inline-flex shrink-0 items-center gap-1 font-semibold text-semantic-amber">
                    <span aria-hidden="true" className="size-1.5 rounded-full bg-pending" />
                    Required
                  </span>
                ) : null}
                <RelativeTime iso={createdAt} ago className="ms-auto shrink-0 text-xs text-muted-foreground" />
              </span>
            </button>
          )
        })}
      </div>

      {barrierText ? (
        <p data-slot="card-dock-barrier" className="text-xs text-muted-foreground tabular-nums">
          {barrierText}
        </p>
      ) : null}
    </div>
  )
}

export function CardDockStrip({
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
  const { tabRefs, handleKeyDown } = useTablistNavigation(tabs.length)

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

export function StackStrip({
  dockId,
  panelDomId,
  tabs,
  activeTabId,
  effectiveActiveTabId,
  totalItemCount,
  barrierText,
  host,
  resolveTitle,
  onSelectDockTab,
  onSelectNeedsYouTab,
}: {
  dockId: string
  panelDomId: string | undefined
  tabs: readonly DockTab[]
  activeTabId: string | null
  effectiveActiveTabId: string | null
  totalItemCount: number
  barrierText: string | undefined
  host: CardViewHost | undefined
  resolveTitle: (tab: DockTab) => string | undefined
  onSelectDockTab: (tab: DockTab) => void
  onSelectNeedsYouTab: (tab: DockTab) => void
}) {
  if (host?.needsYou && !host.besideNeedsYou) {
    if (tabs.length <= 1) return null
    return (
      <NeedsYouCardSelector
        dockId={dockId}
        panelDomId={panelDomId}
        tabs={tabs}
        activeTabId={effectiveActiveTabId}
        barrierText={barrierText}
        ask={host.ask}
        stripSlot="card-dock-strip"
        resolveTitle={resolveTitle}
        onSelectTab={onSelectNeedsYouTab}
      />
    )
  }
  if (tabs.length === 0) return null
  return (
    <CardDockStrip
      dockId={dockId}
      panelDomId={panelDomId}
      tabs={tabs}
      activeTabId={activeTabId}
      totalItemCount={totalItemCount}
      barrierText={barrierText}
      onSelectTab={onSelectDockTab}
    />
  )
}

export function StackPanelSlot({
  host,
  dockId,
  panelDomId,
  tabs,
  effectiveActiveTabId,
  barrierText,
  resolveTitle,
  onSelectNeedsYouTab,
  panel,
}: {
  host: CardViewHost | undefined
  dockId: string
  panelDomId: string | undefined
  tabs: readonly DockTab[]
  effectiveActiveTabId: string | null
  barrierText: string | undefined
  resolveTitle: (tab: DockTab) => string | undefined
  onSelectNeedsYouTab: (tab: DockTab) => void
  panel: ReactNode
}) {
  if (!host?.besideNeedsYou) return <>{panel}</>
  return (
    <NeedsYouPanePortal>
      {tabs.length > 1 ? (
        <NeedsYouCardSelector
          dockId={`${dockId}-pane`}
          panelDomId={panelDomId}
          tabs={tabs}
          activeTabId={effectiveActiveTabId}
          barrierText={barrierText}
          ask={host.ask}
          stripSlot="needs-you-selector"
          resolveTitle={resolveTitle}
          onSelectTab={onSelectNeedsYouTab}
        />
      ) : null}
      {panel}
    </NeedsYouPanePortal>
  )
}
