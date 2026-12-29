import { useLayoutEffect, useRef, type RefObject } from 'react'
import { useHref } from 'react-router'
import { useProjectPath } from '@/lib/project-router'
import { revealCardControl } from '@/components/card-panel-slot'
import type { Evidence } from './decision-target'
import type { TaskPage } from './task-page'

// Only To do groups several cards in one tab. Other cards can move their intro outside the article.
function todoId(link: HTMLAnchorElement) {
  return link.closest<HTMLElement>('[data-slot="card-dock-todo"] [data-card-id]')?.dataset.cardId
}

function matching(panel: HTMLElement | null, link: HTMLAnchorElement, card: string | undefined) {
  return [...panel?.querySelectorAll('a') ?? []].filter(node => node.href === link.href && todoId(node) === card)
}

/** An intro link can remount. Remember its occurrence within this decision, never the URL alone. */
export function evidenceOrigin(link: HTMLAnchorElement) {
  const panel = link.closest<HTMLElement>('div[data-tab-id]')
  const card = todoId(link)
  return { link, tab: panel?.dataset.tabId, card, index: matching(panel, link, card).indexOf(link) }
}

type Origin = ReturnType<typeof evidenceOrigin>

function returnFocus(layout: HTMLElement, { link, tab, card, index }: Origin) {
  // Once React removed the pane or the settled form, their focus is on body. Never
  // interrupt a separate edit when the last answer arrived in another window.
  const active = document.activeElement
  if (active && active !== document.body && !active.matches('[data-slot="side-pane-switch"]')) return
  const panel = [...layout.querySelectorAll<HTMLElement>('div[data-tab-id]')].find(node => node.dataset.tabId === tab)
  const links = matching(panel ?? null, link, card)
  const control = links.includes(link) ? link : links[index] ?? panel?.querySelector<HTMLElement>('[data-slot="ask-show-context"]')
  if (control && panel) {
    control.focus({ preventScroll: true })
    revealCardControl(panel.querySelector<HTMLElement>('[data-slot="action-view"]') ?? panel, control)
  } else layout.querySelector<HTMLElement>('[data-slot="thread-composer-slot"] textarea')?.focus({ preventScroll: true })
}

function destination(pane: HTMLElement, path: string | undefined) {
  if (pane.dataset.kind === 'changes') {
    const file = [...pane.querySelectorAll<HTMLElement>('[data-slot="diff-file"]')].find(node => node.dataset.path === path)
    return file?.querySelector<HTMLElement>('[data-slot="diff-file-header"]')
  }
  return pane.querySelector<HTMLElement>('[data-slot="file-preview-head"] > span, [data-slot="file-preview"] h2, [data-slot="gh-description-card"] :is(h1,h2), [data-slot="report-bar"] h1')
}

/** The flat diff first scrolls over estimated heights. After its first paint the
 * preceding files have their measured heights. Leave virtual positioning to the diff. */
function alignFile(header: HTMLElement) {
  const file = header.closest('[data-virtualized="false"] [data-slot="diff-file"]')
  if (!file) return
  requestAnimationFrame(() => requestAnimationFrame(() => {
    if (document.activeElement === header) file.scrollIntoView({ block: 'start', behavior: 'instant' })
  }))
}

/** The pane stays mounted while a lazy view, a virtual file or a publication redirect arrives.
 * Once the user moves focus elsewhere, the result must not take it back. */
function focusPane(pane: HTMLElement, path: string | undefined) {
  const observer = new MutationObserver(arrive)
  function stop() {
    observer.disconnect()
    pane.removeEventListener('blur', stop)
  }
  function arrive() {
    const node = destination(pane, path)
    if (!node) return
    stop()
    if (!node.hasAttribute('tabindex') && node.tabIndex < 0) node.tabIndex = -1
    node.focus({ preventScroll: true })
    alignFile(node)
  }
  pane.focus({ preventScroll: true })
  pane.addEventListener('blur', stop)
  observer.observe(pane, { childList: true, subtree: true })
  arrive()
  return stop
}

/** The parent layout runs after the card slot's layout effect has moved and restored the form.
 * A new click replaces both the pending arrival and the return address. */
export function useDecisionFocus(layout: RefObject<HTMLElement | null>, session: string, page: Pick<TaskPage, 'side' | 'route'>, temporary: boolean, target?: Evidence) {
  const task = useHref(useProjectPath()(session))
  const current = useRef<{ task: string; origin: Origin; temporary: boolean; stop: () => void } | null>(null)
  useLayoutEffect(() => {
    const root = layout.current
    const previous = current.current
    if (!root) return
    if (previous && (!page.side || previous.task !== task)) {
      previous.stop()
      current.current = null
      if (previous.temporary && previous.task === task && (page.route === 'session' || page.route === 'needs-you')) returnFocus(root, previous.origin)
    }
    if (!page.side || !target?.origin || target.origin === previous?.origin) return
    const pane = root.querySelector<HTMLElement>('[data-slot="preview-pane"]')
    if (!pane) return
    previous?.stop()
    current.current = { task, temporary, origin: target.origin, stop: focusPane(pane, target.path) }
  })
  useLayoutEffect(() => () => { current.current?.stop(); current.current = null }, [])
}
