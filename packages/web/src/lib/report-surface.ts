/* The surface an HTML report shows on in the Dark theme (hearsay-tools/squawk#4837), stored per
 * browser like `cez-theme`. `paper` keeps the report's light page and dims it; `dark` gives a
 * report a dark fallback page. With no stored choice, each report gets the surface that suits it
 * (`auto`): see `prepareReport` in `html-report.ts`. All report frames on the page share one choice. */
import { useCallback, useSyncExternalStore } from 'react'
import type { ReportSurface } from '@/lib/html-report'

export const REPORT_SURFACE_STORAGE_KEY = 'cez-report-surface'

export type ReportSurfaceChoice = ReportSurface | 'auto'

export function readStoredReportSurface(): ReportSurfaceChoice {
  try {
    const raw = localStorage.getItem(REPORT_SURFACE_STORAGE_KEY)
    return raw === 'paper' || raw === 'dark' ? raw : 'auto'
  } catch {
    return 'auto'
  }
}

const listeners = new Set<() => void>()
/** The choice for this page when the browser refused to store it (private mode). */
let unstored: ReportSurface | null = null

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  const onStorage = (event: StorageEvent) => { if (event.key === REPORT_SURFACE_STORAGE_KEY) listener() }
  window.addEventListener('storage', onStorage)
  return () => { listeners.delete(listener); window.removeEventListener('storage', onStorage) }
}

const snapshot = (): ReportSurfaceChoice => unstored ?? readStoredReportSurface()

/** The stored surface choice and its setter. */
export function useReportSurface(): [ReportSurfaceChoice, (surface: ReportSurface) => void] {
  const choice = useSyncExternalStore(subscribe, snapshot, () => 'auto' as const)
  const choose = useCallback((surface: ReportSurface) => {
    try {
      localStorage.setItem(REPORT_SURFACE_STORAGE_KEY, surface)
      unstored = null
    } catch {
      unstored = surface
    }
    for (const listener of listeners) listener()
  }, [])
  return [choice, choose]
}
