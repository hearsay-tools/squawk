import { useCallback, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'

/** A different portal target remounts the form. Keep one target and move it between empty
 * slots instead. React owns the slots and the contents, never the node that moves. */
export function useCardPanelSlot() {
  const [target] = useState(() => {
    const node = document.createElement('div')
    node.className = 'contents'
    return node
  })
  const attach = useCallback((slot: HTMLDivElement) => {
    slot.append(target)
    return () => { target.remove() }
  }, [target])
  return {
    slot: <div className="contents" ref={attach} />,
    portal: (body: ReactNode) => createPortal(body, target),
  }
}
