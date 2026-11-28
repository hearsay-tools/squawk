import { isColumnExpanded, type NormalizedExpandedColumns, type TaskColumnDefinition } from './task-columns'

/** Per status group. Small lists retain native find-in-page and normal flow (ADR 0034). */
export const TASK_LIST_VIRTUALIZE_THRESHOLD = 100
export function virtualizeTaskList(count: number, override: string | null): boolean {
  if (override === 'flat') return false
  return override === 'virtual' || count >= TASK_LIST_VIRTUALIZE_THRESHOLD
}

/** Keep keyboard neighbours mounted so Tab can cross the viewport boundary. */
export function taskListKeepMounted(keys: readonly string[], focused: string | null): number[] {
  const index = focused === null ? -1 : keys.indexOf(focused)
  return index < 0 ? [] : [index - 1, index, index + 1].filter((item) => item >= 0 && item < keys.length)
}


/** Match the resource table's readable column widths while giving spare space to the title. */
export function taskResourceGrid(columns: readonly TaskColumnDefinition[], expanded: NormalizedExpandedColumns) {
  const widths = columns.map((column) => {
    if (!isColumnExpanded(column.id, expanded)) return 42
    return Number.parseFloat(column.resourceWidth ?? column.width ?? '100')
  })
  return {
    '--task-columns': columns.map((column, index) => column.id === 'task' ? 'minmax(220px, 1fr)' : `${widths[index]}px`).join(' '),
    minInlineSize: widths.reduce((sum, width, index) => sum + (columns[index]?.id === 'task' ? 220 : width), 0),
  }
}

/** A preview is a second ARIA row, while remaining in its run's one virtual item. */
export function taskListRowIndexes(keys: readonly string[], expanded: ReadonlySet<string>) {
  let next = 2
  const indexes = keys.map((key) => { const index = next; next += expanded.has(key) ? 2 : 1; return index })
  return { indexes, rowCount: next - 1 }
}
