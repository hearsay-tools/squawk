import * as React from 'react'

import {
  LIGHT_MEDIA_QUERY,
  applyFaviconTheme,
  applyThemeColor,
  applyResolvedTheme,
  readStoredTheme,
  resolveTheme,
  systemPrefersLight,
  writeStoredTheme,
  type ResolvedTheme,
  type Theme,
} from '@/lib/theme'

type ThemeContextValue = {
  /** What the user chose: `light`, `dark`, or `system`. */
  theme: Theme
  /** What is actually painting — `system` collapsed against the OS preference. */
  resolvedTheme: ResolvedTheme
  /** Applies the theme; `true` when it is also stored for the next page load. */
  setTheme: (theme: Theme) => boolean
}

const ThemeContext = React.createContext<ThemeContextValue | null>(null)

/** Owns the theme preference: seeds from `localStorage` (the same value the pre-paint script in
 *  index.html already stamped, so mounting never repaints), tracks the OS preference live, and
 *  keeps the root element in sync. */
export function ThemeProvider({ children }: { children: React.ReactNode }) {
  const [theme, setThemeState] = React.useState<Theme>(readStoredTheme)
  const [prefersLight, setPrefersLight] = React.useState<boolean>(systemPrefersLight)

  React.useEffect(() => {
    const query = window.matchMedia?.(LIGHT_MEDIA_QUERY)
    if (!query) return
    // Re-read on subscribe: the OS can flip between the initial render and this effect.
    setPrefersLight(query.matches)
    const onChange = (event: MediaQueryListEvent) => setPrefersLight(event.matches)
    query.addEventListener('change', onChange)
    return () => query.removeEventListener('change', onChange)
  }, [])

  const resolvedTheme = resolveTheme(theme, prefersLight)

  // Layout effect, not effect: the class must land before the browser paints the mounted tree.
  React.useLayoutEffect(() => {
    applyResolvedTheme(document.documentElement, resolvedTheme)
    // Same resolved value drives the tab icon (#143), so ThemeToggle swaps it without a reload.
    applyFaviconTheme(resolvedTheme)
    applyThemeColor(document.documentElement)
  }, [resolvedTheme])

  const setTheme = React.useCallback((next: Theme) => {
    setThemeState(next)
    return writeStoredTheme(next)
  }, [])

  const value = React.useMemo<ThemeContextValue>(
    () => ({ theme, resolvedTheme, setTheme }),
    [theme, resolvedTheme, setTheme]
  )

  return <ThemeContext.Provider value={value}>{children}</ThemeContext.Provider>
}

export function useTheme(): ThemeContextValue {
  const context = React.useContext(ThemeContext)
  if (!context) throw new Error(`Squawk: useTheme() must be called inside <ThemeProvider>`)
  return context
}

/** The painting theme, or null outside a `ThemeProvider` (isolated component tests, embeds). */
export function useOptionalResolvedTheme(): ResolvedTheme | null {
  return React.useContext(ThemeContext)?.resolvedTheme ?? null
}
