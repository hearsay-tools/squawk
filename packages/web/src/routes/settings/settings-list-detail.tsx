import { useRef, type ReactNode } from 'react'

import { useSplitCapacity } from '@/components/page-shell'
import { DisclosureButton } from '@/components/ui/disclosure'
import { cn } from '@/lib/utils'

/**
 * A compact Settings list with one scannable row per item (hearsay-tools/squawk#4380). Where the
 * page is wide enough for the split layout (the same `PAGE_SHELL_SPLIT_MIN_WIDTH` Reports uses),
 * the selected item's detail opens in a side pane, and the first item is shown when nothing is
 * picked. On a narrow page the picked row expands in place, and a second click folds it again.
 *
 * The detail renders once, in one place, so its fields keep one id each and register one draft,
 * and it remounts for each item, so local input never carries from one item to the next.
 */
export function SettingsListDetail<T>({
  slot,
  label,
  items,
  itemKey,
  selectedKey,
  onSelect,
  row,
  detail,
  empty,
}: {
  /** `data-slot` of the root; rows get `<slot>-row`, the detail `<slot>-detail`. */
  slot: string
  /** Accessible name of the row list. */
  label: string
  items: readonly T[]
  itemKey: (item: T) => string
  selectedKey: string | null
  onSelect: (key: string | null) => void
  /** The row's one-line summary. */
  row: (item: T) => ReactNode
  detail: (item: T) => ReactNode
  empty: ReactNode
}) {
  const host = useRef<HTMLDivElement>(null)
  const wide = useSplitCapacity(host)
  const selected = items.find((item) => itemKey(item) === selectedKey)
  const shown = selected ?? (wide ? items[0] : undefined)
  const shownKey = shown === undefined ? null : itemKey(shown)

  return (
    <div ref={host} data-slot={slot} data-layout={wide ? 'split' : 'stack'} className="settings-list-detail">
      {items.length === 0 ? (
        empty
      ) : (
        <>
          <ul aria-label={label} className="settings-list-detail-rows">
            {items.map((item) => {
              const key = itemKey(item)
              const open = key === shownKey
              return (
                <li key={key} data-key={key} data-selected={open ? 'true' : undefined}>
                  {wide ? (
                    // A list-detail selector, not a fold: the detail opens in the side pane.
                    <button
                      type="button"
                      data-slot={`${slot}-row`}
                      data-key={key}
                      aria-pressed={open}
                      onClick={() => onSelect(key)}
                      className={cn('settings-list-detail-row', open && 'is-open')}
                    >
                      <span className="min-w-0 flex-1">{row(item)}</span>
                    </button>
                  ) : (
                    <DisclosureButton
                      data-slot={`${slot}-row`}
                      data-key={key}
                      aria-pressed={open}
                      open={open}
                      onClick={() => onSelect(open ? null : key)}
                      className={cn('settings-list-detail-row', open && 'is-open')}
                    >
                      <span className="min-w-0 flex-1">{row(item)}</span>
                    </DisclosureButton>
                  )}
                  {!wide && open ? (
                    <div data-slot={`${slot}-detail`} className="settings-list-detail-inline">
                      {detail(item)}
                    </div>
                  ) : null}
                </li>
              )
            })}
          </ul>
          {wide && shown !== undefined ? (
            // Keyed by the item, so a half-typed value in one item's detail never shows under the next.
            <section key={shownKey} data-slot={`${slot}-detail`} className="settings-list-detail-pane">
              {detail(shown)}
            </section>
          ) : null}
        </>
      )}
    </div>
  )
}
