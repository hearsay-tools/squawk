import type * as React from 'react'

import { SunMoonIcon } from '@/components/design-icons'

import { useTheme } from '@/components/theme-provider'
import type { Theme } from '@/lib/theme'

/* A rail row, like the rail links beside it: the rail's row class owns its size (fixes #378 — the
 * legacy text toggle clipped in the sidebar footer).
 * It cycles rather than opening a menu: three states, one target, no popover to hit on mobile.
 * The icon shows the *choice*, not the resolved palette — otherwise `system` would be invisible. */

/** Exported because the ⌘K palette's "Toggle theme" action must cycle exactly like this button —
 *  one order, defined once. */
export const NEXT_THEME: Record<Theme, Theme> = { light: 'dark', dark: 'system', system: 'light' }
const LABEL: Record<Theme, string> = { light: 'light', dark: 'dark', system: 'system' }

/** `showLabel`: the expanded project rail (#711) spells the choice out beside the icon,
 *  "Theme · System". The accessible name is the same either way. */
/** Other button props pass through, before its own: a tooltip trigger wrapping it hands over its
 *  handlers and ref, and its slot name stays `theme-toggle`. Its name shows in that tooltip (the
 *  rail's), so the button carries no native `title`. */
export function ThemeToggle({ className, showLabel = false, labelClassName, onClick, ...rest }: { className?: string | undefined; showLabel?: boolean; labelClassName?: string } & Omit<React.ComponentPropsWithRef<'button'>, 'className' | 'children'>) {
  const { theme, setTheme } = useTheme()
  const next = NEXT_THEME[theme]
  const Icon = SunMoonIcon

  return (
    <button
      {...rest}
      type="button"
      className={className}
      data-slot="theme-toggle"
      data-theme-pref={theme}
      aria-label={`Theme: ${LABEL[theme]}. Switch to ${LABEL[next]}.`}
      onClick={(event) => {
        // A wrapping tooltip trigger closes its tooltip on click: keep its handler.
        onClick?.(event)
        setTheme(next)
      }}
    >
      <Icon aria-hidden="true" />
      {showLabel ? <span className={labelClassName}>Theme · {theme.charAt(0).toUpperCase() + theme.slice(1)}</span> : null}
    </button>
  )
}
