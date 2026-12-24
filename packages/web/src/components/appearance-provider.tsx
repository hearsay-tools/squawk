import * as React from 'react'

import { putWorkspaceUiState } from '@/api/client'
import { putMainWorkspaceUiState } from '@/api/client-hosts'
import { mainQueryKeys, useMainWorkspaceUiState } from '@/api/hosts'
import { useWorkspaceUiState, workspaceQueryKeys } from '@/api/queries'
import { isHostPrefixed } from '@/lib/host-context'
import {
  applyAppearance,
  normalizeAppearance,
  readStoredAppearance,
  writeStoredAppearance,
  type Accent,
  type Appearance,
  type Density,
  type Width,
} from '@/lib/appearance'
import { useUiStateSave } from '@/lib/use-ui-state-save'

type AppearanceContextValue = {
  accent: Accent
  density: Density
  width: Width
  /** Each setter applies at once and resolves `true` once the workspace store holds the choice. */
  setAccent: (accent: Accent) => Promise<boolean>
  setDensity: (density: Density) => Promise<boolean>
  setWidth: (width: Width) => Promise<boolean>
}

const AppearanceContext = React.createContext<AppearanceContextValue | null>(null)

/** Owns accent, density and reading width (Settings → Appearance, R6 Step 1.3).
 *
 *  Boot order, mirroring the theme's no-flash contract:
 *   1. the pre-paint script in index.html stamps density/width deviations from the localStorage
 *      mirror before the bundle loads; the sole accent needs no DOM attribute;
 *   2. this provider draws the same mirror until the first read answers, so mounting never
 *      repaints;
 *   3. from then on it draws the server value, with the changes being saved on top. What it
 *      draws is mirrored, so the next cold load pre-paints it.
 *
 *  The store is the GLOBAL one (`~/.cezar/ui-state.json`) since the multi-project split
 *  (step 3.5, spec §"Settings split"): appearance describes the person at the keyboard,
 *  not a repo, and this provider sits ABOVE the router — it has no project scope to write to
 *  in the first place. Migration 001 copied the pre-existing per-repo value up, so upgrading
 *  keeps whatever the boot project had; the per-repo key is left alone and simply ignored.
 *
 *  A write sends the FULL `appearance` object, built from the server's object and never from the
 *  mirror: the server merges ui-state shallowly (top-level keys), so a field the mirror does not
 *  know would be lost.
 */
export function AppearanceProvider({ children }: { children: React.ReactNode }) {
  // Appearance has one owner — the main server (spec § Architecture 4, hearsay-tools/squawk#4540).
  // At the local root we share `workspaceQueryKeys.uiState` (zero extra requests); under a remote
  // host prefix we read and write through the main server's API, never the remote host's.
  const hostPrefixed = isHostPrefixed()
  const localUiState = useWorkspaceUiState(!hostPrefixed)
  const mainUiState = useMainWorkspaceUiState(hostPrefixed)
  const uiState = hostPrefixed ? mainUiState : localUiState
  const uiStateKey = hostPrefixed ? mainQueryKeys.uiState : workspaceQueryKeys.uiState
  const [mirrored] = React.useState<Appearance>(readStoredAppearance)
  const { pending, save } = useUiStateSave<'appearance', Partial<Appearance>>({
    uiState,
    queryKey: uiStateKey,
    field: 'appearance',
    put: hostPrefixed ? putMainWorkspaceUiState : putWorkspaceUiState,
    toValue: (stored, change) => ({ ...normalizeAppearance(stored.appearance), ...change }),
  })

  const stored = uiState.data
  const appearance = React.useMemo<Appearance>(
    () => Object.assign({}, stored === undefined ? mirrored : normalizeAppearance(stored.appearance), ...pending),
    [stored, mirrored, pending],
  )

  // Layout effect, not effect: the attributes must land before the browser paints the tree.
  React.useLayoutEffect(() => {
    applyAppearance(document.documentElement, appearance)
  }, [appearance])

  React.useEffect(() => writeStoredAppearance(appearance), [appearance])

  const setAccent = React.useCallback((accent: Accent) => save({ accent }), [save])
  const setDensity = React.useCallback((density: Density) => save({ density }), [save])
  const setWidth = React.useCallback((width: Width) => save({ width }), [save])

  const value = React.useMemo<AppearanceContextValue>(
    () => ({
      accent: appearance.accent,
      density: appearance.density,
      width: appearance.width,
      setAccent,
      setDensity,
      setWidth,
    }),
    [appearance, setAccent, setDensity, setWidth],
  )

  return <AppearanceContext.Provider value={value}>{children}</AppearanceContext.Provider>
}

export function useAppearance(): AppearanceContextValue {
  const context = React.useContext(AppearanceContext)
  if (!context) throw new Error(`Squawk: useAppearance() must be called inside <AppearanceProvider>`)
  return context
}
