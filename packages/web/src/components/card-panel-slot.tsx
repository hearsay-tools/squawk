import { useCallback, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'

function scrollBox(panel: HTMLElement) {
  return panel.querySelector<HTMLElement>('[data-slot="action-view"], [data-slot="ask-body"]') ?? panel
}

function selection(field: HTMLElement | null) {
  if (!(field instanceof HTMLTextAreaElement || field instanceof HTMLInputElement)) return
  const { selectionStart, selectionEnd, selectionDirection } = field
  if (selectionStart === null || selectionEnd === null) return
  return () => field.setSelectionRange(selectionStart, selectionEnd, selectionDirection ?? undefined)
}

function beforeMove(panel: HTMLElement, target: HTMLElement, key: string) {
  const active = document.activeElement
  const field = active instanceof HTMLElement && panel.contains(active) ? active : null
  const scroll = scrollBox(panel)
  const inner = [...target.querySelectorAll<HTMLElement>('*')]
    .filter(node => node !== scroll && (node.scrollTop || node.scrollLeft))
    .map(node => ({ node, top: node.scrollTop, left: node.scrollLeft }))
  return { key, field, selection: selection(field), top: scroll.scrollTop, inner }
}

/** The lowest viewport position where a control of the card is in plain view: above the sticky
 * footer, and above the 56px end fade on top of it (`data-overflow-end`, session-layout.css). */
export function cardControlEnd(view: HTMLElement, field?: HTMLElement) {
  const { bottom } = view.getBoundingClientRect()
  const footer = view.querySelector<HTMLElement>('[data-slot="ask-footer"], [data-slot="card-actions"]')
  if (!footer || (field && footer.contains(field)) || footer.closest('[data-slot="card-dock-todo"]')) return bottom
  return Math.min(bottom, footer.getBoundingClientRect().top - (view.hasAttribute('data-overflow-end') ? 56 : 0))
}

/** The dock may scroll only the answers, the frame also the context. A saved offset
 * can put a focused field behind the sticky footer or its fade. Never scroll Session to reveal it. */
export function revealCardControl(view: HTMLElement, field: HTMLElement) {
  if (!view.contains(field)) return
  const box = view.getBoundingClientRect()
  const control = field.getBoundingClientRect()
  const end = cardControlEnd(view, field)
  const ring = end - box.top >= control.height + 8 ? 4 : 0
  if (control.top < box.top + ring || control.height > end - box.top) view.scrollTop += control.top - box.top - ring
  else if (control.bottom > end - ring) view.scrollTop += control.bottom - end + ring
}

function afterMove(panel: HTMLElement, saved: ReturnType<typeof beforeMove>) {
  const { field } = saved
  if (field && document.activeElement === document.body) {
    if (panel.contains(field)) field.focus({ preventScroll: true })
    if (document.activeElement === field) saved.selection?.()
    else (panel.querySelector<HTMLElement>('[data-slot="decision-frame"]') ?? panel).focus({ preventScroll: true })
  }
  const view = scrollBox(panel)
  view.scrollTop = saved.top
  for (const { node, top, left } of saved.inner) {
    node.scrollTop = top
    node.scrollLeft = left
  }
  if (field && field === document.activeElement) revealCardControl(view, field)
}

/** A different portal target remounts the form. Keep one target and move it between empty
 * slots instead. React owns the slots and the contents, never the node that moves. */
export function useCardPanelSlot(key: string | undefined) {
  const [target] = useState(() => {
    const node = document.createElement('div')
    node.className = 'contents'
    return node
  })
  const saved = useRef<ReturnType<typeof beforeMove> | null>(null)
  const attach = useCallback((slot: HTMLDivElement) => {
    const panel = slot.closest<HTMLElement>('[data-tab-id]')!
    slot.append(target)
    return () => {
      if (key) saved.current = beforeMove(panel, target, key)
      target.remove()
    }
  }, [target, key])
  // Restore after the destination has set up its scroller. A newly opened side pane can
  // register its slot one render later. A fold, a settle or a task switch cancels the move.
  useLayoutEffect(() => {
    if (saved.current?.key !== key) saved.current = null
    const panel = target.closest<HTMLElement>('[data-tab-id]')
    if (panel && saved.current) {
      afterMove(panel, saved.current)
      saved.current = null
    }
  })
  return {
    slot: <div className="contents" ref={attach} />,
    portal: (body: ReactNode) => createPortal(body, target),
  }
}
