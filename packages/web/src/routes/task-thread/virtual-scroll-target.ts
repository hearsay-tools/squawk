import type { VirtualizerHandle } from 'virtua'

/** How long a held target follows its row after the row last moved. */
const SETTLE_MS = 150

/**
 * Scrolls a virtualized thread without virtua's `scrollTo` and `scrollToIndex`. Those keep their
 * target, write it again on every later row measurement and cannot be cancelled, so they undo a
 * reader's scroll that mounts unmeasured rows.
 *
 * Virtua adds its resize compensation to its stored offset. The scroll event gives it the new
 * offset before the next measurement. It waits for a microtask because virtua renders inside
 * `flushSync`, which React refuses during a commit.
 */
export function writeVirtualOffset(scroller: HTMLElement, handle: () => VirtualizerHandle | null, top: number): void {
  scroller.scrollTop = top
  queueMicrotask(() => {
    const current = handle()
    if (current && scroller.isConnected && current.scrollOffset !== scroller.scrollTop) scroller.dispatchEvent(new Event('scroll'))
  })
}

/**
 * Applies `target` now, and again before paint each time measured rows move it. Returns the
 * cancel, which a reader gesture must call. `target` returns null while its row has no position.
 */
export function holdScrollTarget(content: HTMLElement, target: () => number | null, write: (top: number) => void): () => void {
  let applied: number | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  const apply = () => {
    const top = target()
    if (top === null || (applied !== undefined && Math.abs(top - applied) <= 0.5)) return
    applied = top
    write(top)
    clearTimeout(timer)
    timer = setTimeout(cancel, SETTLE_MS)
  }
  const observer = new MutationObserver(apply)
  const cancel = () => {
    observer.disconnect()
    clearTimeout(timer)
  }
  timer = setTimeout(cancel, SETTLE_MS)
  observer.observe(content, { childList: true, subtree: true, attributes: true, attributeFilter: ['style'] })
  apply()
  return cancel
}
