import { DecisionPullRequest, useDecisionRun } from './decision-links'
import './action-view.css'
import { useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import type { SupervisorCard } from '@open-mercato/cezar-api-client'
import { toSupervisorCardSummary, type CardPullRequestIdentity } from '@open-mercato/cezar-api-client/contract/cards'
import { DEFAULT_PULL_REQUEST_HOST } from '@open-mercato/cezar-api-client/contract/pull-request-urls'

import { matchesQuestionCardAsk } from '@/components/card-views'
import { DecisionFrame, type DecisionFrameProps } from '@/components/decision-frame'
import { ReferenceChip } from '@/components/reference-chip'
import { Button } from '@/components/ui/button'
import type { DockStandaloneAskTab, DockTab } from '@/lib/card-dock-state'
import { cardLinkPill } from '@/lib/supervisor-cards'
import { cn } from '@/lib/utils'
import { AskContext } from './ask-card'
import { firstAnswerControl } from './pending-ask-navigation'
import { TaskFileScope } from './task-file-scope'
import type { ThreadAsk } from './thread-state'
import { useAnswersBelow } from './use-answers-below'

/** The pull request a card names, as the shared reference chip. */
export function CardPullRequestChip({ title, pr }: { title: string; pr: CardPullRequestIdentity }) {
  const run = useDecisionRun()
  const url = `https://${pr.host ?? DEFAULT_PULL_REQUEST_HOST}/${pr.owner}/${pr.repo}/pull/${pr.number}`
  const chip = <ReferenceChip taskTitle={title} reference={{ kind: 'PR', number: pr.number, url }} />
  return run ? <DecisionPullRequest number={pr.number} url={url}>{chip}</DecisionPullRequest> : chip
}

function ActionCardLink({ card }: { card: SupervisorCard }) {
  const { pr } = toSupervisorCardSummary(card)
  const link = cardLinkPill(card)
  if (pr) return <CardPullRequestChip title={card.title} pr={pr} />
  if (!link) return null
  return (
    <a href={link.href} target="_blank" rel="noopener noreferrer" className="inline-flex min-h-tap min-w-0 items-center wrap-anywhere text-link-foreground underline focus-visible:outline-2 active:opacity-75">
      {link.label}
    </a>
  )
}

export function ChecklistHeading({ card }: { card: SupervisorCard }) {
  return <header data-slot="action-header" className="flex flex-wrap items-center gap-2 text-sm font-medium">
    <h3>{card.title}</h3>
    <ActionCardLink card={card} />
  </header>
}

function ActionLinksOnly({ card }: { card: SupervisorCard }) {
  const { pr } = toSupervisorCardSummary(card)
  const link = cardLinkPill(card)
  if (!pr && !link) return null
  return (
    <div data-slot="action-header" className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
      <ActionCardLink card={card} />
    </div>
  )
}

function StandaloneIntro({ tab, ask, column }: {
  column: boolean
  tab: DockStandaloneAskTab
  ask: ThreadAsk | undefined
}) {
  const live = ask?.id === tab.ask.id ? ask : undefined
  const context = live?.context ?? tab.ask.context
  return context ? <AskContext plain={column} text={context} ts={live?.ts ?? tab.ask.ts} /> : null
}

function ActionIntro({ tab, ask, column }: {
  column: boolean
  tab: DockTab
  ask: ThreadAsk | undefined
}) {
  if (tab.kind === 'todo') return null
  if (tab.kind === 'standalone-ask') return <StandaloneIntro column={column} tab={tab} ask={ask} />
  const live = ask && matchesQuestionCardAsk(tab.card, ask) ? ask : undefined
  const context = tab.view.drawsContent ? undefined : tab.card.context
  return (
    <>
      <ActionLinksOnly card={tab.card} />
      {context ? <AskContext plain={column} text={context} ts={live?.ts ?? tab.card.createdAt} /> : null}
    </>
  )
}

/** Scope focus to the form, not a control of the context, an attachment, the live facts, a review comment or the jump row. */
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
    if (!control.matches(':disabled') && !control.closest('[hidden], [inert], [data-slot="card-context"], [data-slot="card-attachments"], [data-slot="pr-brief"], [data-slot="pr-facts"], [data-slot="review-threads-now"], [data-slot="review-thread-text"], [data-slot="action-header"]')) {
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

export function ActionView({ tab, runId, projectId, linkedCardId, ask, frame, children }: {
  tab: DockTab
  runId: string
  projectId?: string | undefined
  frame?: DecisionFrameProps
  linkedCardId: string | null
  ask?: ThreadAsk | undefined
  children: ReactNode
}) {
  const viewRef = useRef<HTMLDivElement>(null)
  const panelRef = useRef<HTMLDivElement>(null)
  const [showJump, setShowJump] = useState(false)
  const column = Boolean(frame?.fold)
  const targetId = tab.kind === 'todo' ? linkedCardId : null
  useAnswersBelow(viewRef, column)

  useLayoutEffect(() => {
    const view = viewRef.current
    if (!view) return
    const panel = panelRef.current!
    view.scrollTop = 0
    const linked = linkedItem(panel)
    if (linked) scrollToItem(view, linked)
    if (column || typeof IntersectionObserver === 'undefined') return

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
  }, [runId, tab.id, targetId, column])

  function jump() {
    const control = firstActionControl(panelRef.current!)
    if (!control) return
    scrollToItem(viewRef.current!, control)
    control.focus({ preventScroll: true })
  }

  const content = (
    <TaskFileScope runId={runId} projectId={projectId}>
      <ActionIntro column={column} tab={tab} ask={ask} />
      <div
        ref={panelRef}
        data-slot="action-view-card"
        data-linked-card-id={targetId ?? undefined}
        className="@container/question-card-dock"
      >
        {children}
      </div>
    </TaskFileScope>
  )
  if (frame?.fold) return (
    <DecisionFrame {...frame}>
      <div ref={viewRef} data-slot="action-view" className="flex min-h-0 flex-col gap-3 overflow-y-auto overscroll-contain px-4 pb-3">
        <h2 className="text-lg leading-tight font-semibold">{frame.title || frame.task}</h2>
        {content}
      </div>
    </DecisionFrame>
  )
  if (!frame) return <div data-slot="action-view" className="flex min-w-0 flex-col gap-3">{content}</div>
  return (
    <div className="flex h-full min-h-0 min-w-0 flex-col">
      <div ref={viewRef} data-slot="action-view" className="min-h-0 flex-1 overflow-y-auto overscroll-contain [scrollbar-gutter:stable]">
        <div className="mx-auto flex w-full max-w-[var(--measure)] flex-col gap-4 px-3.5 py-4 wrap-break-word md:px-6">
          <DecisionFrame {...frame}>{content}</DecisionFrame>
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
