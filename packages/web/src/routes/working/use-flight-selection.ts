import { useRef, useState, type KeyboardEvent } from 'react'
import { isOverlayOpen, useBareKeys } from '@/lib/bare-keys'
import { usePageEscape } from '@/lib/use-page-escape'
import { shouldTriggerKeyShortcut } from '@/lib/use-command-shortcut'
import type { FlightRow } from './flight-model'

/** A filter hides rows but does not change the pinned task's position in the full order. */
function adjacent(all: FlightRow[], visible: FlightRow[], from: string | undefined, step: number) {
  const index = all.findIndex(row => row.key === from)
  if (index < 0) return visible[0]
  const keys = new Set(visible.map(row => row.key))
  for (let i = index + step; i >= 0 && i < all.length; i += step) {
    if (keys.has(all[i]!.key)) return all[i]
  }
  return undefined
}

export function useFlightSelection(ordered: FlightRow[], rows: FlightRow[], wide: boolean) {
  /** Holds the rows or the empty page, so it is there to take the focus when a row is not. */
  const list = useRef<HTMLDivElement>(null)
  const [pin, setPin] = useState<FlightRow>()
  const [hover, setHover] = useState<string | null>(null)
  const local = rows.filter(row => !row.global?.hostId)
  const current = pin ? ordered.find(row => row.key === pin.key) : undefined
  if (!wide && pin) setPin(undefined)
  if (hover && !local.some(row => row.key === hover)) setHover(null)

  function focusRow(row: FlightRow) {
    const elements = list.current?.querySelectorAll<HTMLElement>('[data-flight-key]') ?? []
    const element = Array.from(elements).find(el => el.dataset.flightKey === row.key)
    const target = element ?? list.current
    target?.focus({ preventScroll: true })
    element?.scrollIntoView?.({ block: 'nearest' })
  }

  // The dial and the lock replace each other, so the focus goes to the row, which stays.
  function reveal(row: FlightRow) {
    focusRow(row)
    if (wide) setPin(row)
  }

  function close() {
    if (pin) focusRow(pin)
    setPin(undefined)
  }

  function move(step: number) {
    const focused = document.activeElement?.closest<HTMLElement>('[data-flight-key]')
    const next = adjacent(ordered, local, pin?.key ?? focused?.dataset.flightKey, step)
    if (next) reveal(next)
  }

  useBareKeys({
    'next-item': local.length ? () => move(1) : undefined,
    'previous-item': local.length ? () => move(-1) : undefined,
  }, 'flight')

  usePageEscape({ onEscape: pin ? close : null, keepsText: '[data-slot="flight-lock"]' })

  function onKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (event.defaultPrevented || isOverlayOpen()) return
    // Links below the rows keep their own keys.
    const { target, currentTarget } = event
    if (target !== currentTarget && !(target instanceof Element && target.closest('[data-slot="flight-list"]'))) return
    const bare = (key: string) => shouldTriggerKeyShortcut(event.nativeEvent, key)
    if (bare('ArrowDown') || bare('ArrowUp')) {
      event.preventDefault()
      move(event.key === 'ArrowDown' ? 1 : -1)
    } else if (bare('Enter') && event.target instanceof HTMLElement && event.target.hasAttribute('data-flight-key')) {
      event.preventDefault()
      event.target.querySelector<HTMLAnchorElement>('[data-slot="flight-title"]')?.click()
    }
  }

  function activate(keys: string[]) {
    const row = local.find(item => item.key === keys[0])
    if (row) reveal(row)
  }
  return {
    list, onKeyDown, activate, hover, setHover, selectedKey: pin?.key ?? null,
    select: wide ? setPin : undefined, close, current, pin,
  }
}

export type FlightSelection = ReturnType<typeof useFlightSelection>
