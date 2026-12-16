import './question-view.css'
import { useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import type { CardUiDescriptor, SupervisorCard } from '@open-mercato/cezar-api-client'
import { toSupervisorCardSummary } from '@open-mercato/cezar-api-client/contract/cards'
import { DEFAULT_PULL_REQUEST_HOST } from '@open-mercato/cezar-api-client/contract/pull-request-urls'

import { matchesQuestionCardAsk } from '@/components/card-views'
import { RelativeTime } from '@/components/data-primitives'
import { Pill } from '@/components/pill'
import { ReferenceChip } from '@/components/reference-chip'
import { Button } from '@/components/ui/button'
import type { DockStandaloneAskTab, DockTab } from '@/lib/card-dock-state'
import { cardLinkPill } from '@/lib/supervisor-cards'
import { cn } from '@/lib/utils'
import { AskContext } from './ask-card'
import { Markdown } from './markdown'
import { firstAnswerControl } from './pending-ask-navigation'
import { TaskFileScope } from './task-file-scope'
import type { ThreadAsk } from './thread-state'

function HeaderLine({ title, kind, blocking, createdAt, children }: {
  title: string
  kind: string
  blocking: boolean
  createdAt: string | undefined
  children?: ReactNode
}) {
  return (
    <header data-slot="action-header" className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
      <h3 className="min-w-0 text-base font-semibold wrap-anywhere text-foreground">{title}</h3>
      <Pill className="min-w-0 wrap-anywhere whitespace-normal">{kind}</Pill>
      {children}
      <RelativeTime iso={createdAt} ago />
      {blocking ? <Pill className="bg-inbox-count text-inbox-count-foreground">Required</Pill> : <span>does not block the task</span>}
    </header>
  )
}

export function ActionHeader({ card, ui }: { card: SupervisorCard; ui: CardUiDescriptor | undefined }) {
  const { pr } = toSupervisorCardSummary(card)
  const link = cardLinkPill(card)
  return (
    <HeaderLine title={card.title} kind={ui?.tabLabel?.trim() || card.kind} blocking={card.blocking} createdAt={card.createdAt}>
      {pr ? (
        <ReferenceChip
          taskTitle={card.title}
          reference={{ kind: 'PR', number: pr.number, url: `https://${pr.host ?? DEFAULT_PULL_REQUEST_HOST}/${pr.owner}/${pr.repo}/pull/${pr.number}` }}
        />
      ) : link ? (
        <a href={link.href} target="_blank" rel="noopener noreferrer" className="inline-flex min-h-tap min-w-0 items-center wrap-anywhere text-link-foreground underline focus-visible:outline-2 active:opacity-75">
          {link.label}
        </a>
      ) : null}
    </HeaderLine>
  )
}

function StandaloneIntro({ tab, ask }: { tab: DockStandaloneAskTab; ask: ThreadAsk | undefined }) {
  const question = tab.ask.questions[0]
  const live = ask?.id === tab.ask.id ? ask : undefined
  const context = live?.context ?? tab.ask.context
  const ts = live?.ts ?? tab.ask.ts
  return (
    <>
      <HeaderLine title={question?.header || question?.question || tab.label} kind={tab.label} blocking createdAt={ts} />
      {context ? <AskContext text={context} ts={ts} /> : null}
    </>
  )
}

function ActionIntro({ tab, ask }: { tab: DockTab; ask: ThreadAsk | undefined }) {
  if (tab.kind === 'todo') return null
  if (tab.kind === 'standalone-ask') return <StandaloneIntro tab={tab} ask={ask} />
  const live = ask && matchesQuestionCardAsk(tab.card, ask) ? ask : undefined
  const context = live?.context ?? tab.card.context
  const question = tab.isQuestion || live !== undefined
  return (
    <>
      <ActionHeader card={tab.card} ui={tab.ui} />
      {context && question ? <AskContext text={context} ts={live?.ts ?? tab.card.createdAt} /> : null}
      {context && !question ? <div data-slot="card-context"><Markdown breaks>{context}</Markdown></div> : null}
    </>
  )
}

/** Scope focus to the form, not the context's copy button or the jump row. */
export function firstActionControl(root: Element): HTMLElement | null {
  const container = root.querySelector<HTMLElement>('[data-slot="action-view-card"]') ?? root
  const panel = linkedItem(container) ?? container
  const ask = panel instanceof HTMLElement && panel.matches('[data-slot="ask-card"]')
    ? panel
    : panel.querySelector<HTMLElement>('[data-slot="ask-card"]')
  if (ask) {
    const reply = ask.dataset.askMode === 'reply' ? ask.querySelector<HTMLElement>('textarea:not(:disabled)') : null
    return reply ?? firstAnswerControl(ask)
  }
  const controls = panel.querySelectorAll<HTMLElement>('button, input:not([type="hidden"]), textarea, select, summary, [contenteditable="true"]')
  for (const control of controls) {
    if (!control.matches(':disabled') && !control.closest('[hidden], [inert], [data-slot="card-context"], [data-slot="action-header"]')) {
      return control
    }
  }
  return null
}

function linkedItem(panel: Element) {
  const id = panel.getAttribute('data-linked-card-id')
  if (!id) return undefined
  return Array.from(panel.querySelectorAll<HTMLElement>('[data-card-id]')).find(item => item.dataset.cardId === id)
}

function scrollToItem(view: HTMLElement, item: HTMLElement) {
  view.scrollTop += item.getBoundingClientRect().top - view.getBoundingClientRect().top - 12
}

export function ActionView({ tab, runId, projectId, linkedCardId, ask, children }: {
  tab: DockTab
  runId: string
  projectId?: string | undefined
  linkedCardId: string | null
  ask?: ThreadAsk | undefined
  children: ReactNode
}) {
  const viewRef = useRef<HTMLDivElement>(null)
  const panelRef = useRef<HTMLDivElement>(null)
  const [showJump, setShowJump] = useState(false)
  const targetId = tab.kind === 'todo' ? linkedCardId : null

  useLayoutEffect(() => {
    const view = viewRef.current!
    const panel = panelRef.current!
    view.scrollTop = 0
    const linked = linkedItem(panel)
    if (linked) scrollToItem(view, linked)
    if (typeof IntersectionObserver === 'undefined') return

    // Switching answer mode or settling a checklist item can replace the control in place.
    let control: HTMLElement | null | undefined
    const visibility = new IntersectionObserver(entries => {
      for (const entry of entries) {
        if (entry.target === control) setShowJump(!entry.isIntersecting)
      }
    }, { root: view })
    const track = () => {
      const next = firstActionControl(panel)
      if (next === control) return
      visibility.disconnect()
      control = next
      setShowJump(false)
      if (control) visibility.observe(control)
    }
    track()
    const changes = new MutationObserver(track)
    changes.observe(panel, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['disabled', 'hidden', 'inert', 'data-ask-mode'],
    })
    return () => {
      changes.disconnect()
      visibility.disconnect()
    }
  }, [runId, tab.id, targetId])

  function jump() {
    const control = firstActionControl(panelRef.current!)
    if (!control) return
    scrollToItem(viewRef.current!, control)
    control.focus({ preventScroll: true })
  }

  return (
    <div className="flex h-full min-h-0 min-w-0 flex-col">
      <div ref={viewRef} data-slot="action-view" className="min-h-0 flex-1 overflow-y-auto overscroll-contain [scrollbar-gutter:stable]">
        <div className="mx-auto flex w-full max-w-[var(--measure)] flex-col gap-4 px-3.5 py-4 wrap-break-word md:px-6">
          <TaskFileScope runId={runId} projectId={projectId}>
            <ActionIntro tab={tab} ask={ask} />
            <div
              ref={panelRef}
              data-slot="action-view-card"
              data-linked-card-id={targetId ?? undefined}
              className="@container/question-card-dock"
            >
              {children}
            </div>
          </TaskFileScope>
        </div>
        {/* Always mounted and sticky inside the scroller: showing or hiding it must not resize the
            scroller or move its content under a pointer. */}
        <Button
          data-slot="action-view-jump"
          type="button"
          variant="outline"
          size="block"
          className={cn('sticky bottom-0 z-10 active:bg-muted', !showJump && 'invisible')}
          inert={!showJump}
          aria-hidden={showJump ? undefined : true}
          onClick={jump}
        >
          Go to the answer
        </Button>
      </div>
    </div>
  )
}
