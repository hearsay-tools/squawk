/* The code workbench's tree width: the pure half, in the shape `lib/sidebar-width.ts` uses. One
 * width serves every workbench (Changes, Files, Repo Changes, the commit list), and it is
 * browser-local because it belongs to the screen, not to the workspace.
 */

export const WORKBENCH_TREE_STORAGE_KEY = 'cez-workbench-tree-width'

/** The bounds, in CSS pixels. The ceiling is half the workbench, so it is measured, not fixed. */
export const MIN_WORKBENCH_TREE_WIDTH = 200
export const DEFAULT_WORKBENCH_TREE_WIDTH = 288

/** How far one arrow key moves the divider. */
export const WORKBENCH_TREE_STEP = 16

/** Half the workbench, never below the minimum. An unmeasured workbench (0) sets no ceiling. */
export function maxWorkbenchTreeWidth(workbenchWidth: number): number {
  if (!(workbenchWidth > 0)) return Number.POSITIVE_INFINITY
  return Math.max(MIN_WORKBENCH_TREE_WIDTH, Math.floor(workbenchWidth / 2))
}

/** Anything (a drag result, a stored string, null) → a width the layout can paint. */
export function clampWorkbenchTreeWidth(raw: unknown, max: number = Number.POSITIVE_INFINITY): number {
  const width = typeof raw === 'number' ? raw : Number(raw)
  if (raw === null || raw === '' || !Number.isFinite(width)) return Math.min(DEFAULT_WORKBENCH_TREE_WIDTH, max)
  return Math.min(max, Math.max(MIN_WORKBENCH_TREE_WIDTH, Math.round(width)))
}

/** The stored width, or the default when storage is empty, unreadable or junk. */
export function readStoredWorkbenchTreeWidth(): number {
  try {
    return clampWorkbenchTreeWidth(localStorage.getItem(WORKBENCH_TREE_STORAGE_KEY))
  } catch {
    return DEFAULT_WORKBENCH_TREE_WIDTH
  }
}

export function writeStoredWorkbenchTreeWidth(width: number): void {
  try {
    localStorage.setItem(WORKBENCH_TREE_STORAGE_KEY, String(clampWorkbenchTreeWidth(width)))
  } catch {
    // Private mode / storage disabled: the width still applies for this page.
  }
}
