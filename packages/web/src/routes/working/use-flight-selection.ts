import { useRef, useState, type KeyboardEvent } from 'react'
import { isOverlayOpen, useBareKeys } from '@/lib/bare-keys'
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
  const list = useRef<HTMLDivElement>(null)
  const [pin, setPin] = useState<FlightRow>()
  const [hover, setHover] = useState<string | null>(null)
  const local = rows.filter(row => !row.global?.hostId)
  const current = pin ? ordered.find(row => row.key === pin.key) : local[0]
  if (!wide && pin) setPin(undefined)
  if (hover && !local.some(row => row.key === hover)) setHover(null)

  function reveal(row: FlightRow, focus: boolean) {
    const elements = list.current?.querySelectorAll<HTMLElement>('[data-flight-key]') ?? []
    const element = Array.from(elements).find(el => el.dataset.flightKey === row.key)
    if (focus) element?.focus({ preventScroll: true })
    element?.scrollIntoView?.({ block: 'nearest' })
    if (wide) setPin(row)
  }

  function move(step: number) {
    const focused = document.activeElement?.closest<HTMLElement>('[data-flight-key]')
    const next = adjacent(ordered, local, wide ? pin?.key : focused?.dataset.flightKey, step)
    if (next) reveal(next, true)
  }

  useBareKeys({
    'next-item': local.length ? () => move(1) : undefined,
    'previous-item': local.length ? () => move(-1) : undefined,
  }, 'flight')

  function onKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (event.defaultPrevented || isOverlayOpen()) return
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
    if (row) reveal(row, false)
  }
  return {
    list, onKeyDown, activate, hover, setHover, selectedKey: pin?.key ?? null,
    select: wide ? setPin : undefined, current, pin,
  }
}

export type FlightSelection = ReturnType<typeof useFlightSelection>
