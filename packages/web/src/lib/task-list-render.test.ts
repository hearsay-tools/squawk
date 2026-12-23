// @vitest-environment node
import { TASK_COLUMNS, taskColumnsForCapabilities, unifiedTableColumns } from './task-columns'
import { describe, expect, it } from 'vitest'
import { taskListKeepMounted, taskResourceGrid, virtualizeTaskList } from './task-list-render'

describe('task list render policy', () => {
  it('retains find-in-page below the per-group threshold and bounds large groups', () => {
    expect(virtualizeTaskList(99, null)).toBe(false)
    expect(virtualizeTaskList(100, null)).toBe(true)
    expect(virtualizeTaskList(1000, 'flat')).toBe(false)
    expect(virtualizeTaskList(3, 'virtual')).toBe(true)
    expect(virtualizeTaskList(3, 'unknown')).toBe(false)
  })
  it('keeps focus and both keyboard neighbours without out-of-range indexes', () => {
    expect(taskListKeepMounted(['a', 'b', 'c'], 'b')).toEqual([0, 1, 2])
    expect(taskListKeepMounted(['a', 'b', 'c'], 'a')).toEqual([0, 1])
    expect(taskListKeepMounted(['a', 'b', 'c'], 'c')).toEqual([1, 2])
    expect(taskListKeepMounted(['a'], 'removed')).toEqual([])
    expect(taskListKeepMounted([], null)).toEqual([])
  })
})

it('sizes the grid to contain every column and lets the task track receive spare width', () => {
  const tracks = (grid: ReturnType<typeof taskResourceGrid>) => grid['--task-columns'].replace(/minmax\(([^,]+), 1fr\)/, '$1').split(' ').map(Number.parseFloat)
  const workflowIndex = TASK_COLUMNS.findIndex((column) => column.id === 'workflow')
  const expanded = taskResourceGrid(TASK_COLUMNS, {})
  expect(expanded['--task-columns'].split(' ').filter((track) => track.endsWith('1fr)'))).toHaveLength(1)
  expect(expanded['--task-columns']).toContain('minmax(220px, 1fr)')
  expect(expanded.minInlineSize).toBeGreaterThanOrEqual(tracks(expanded).reduce((sum, width) => sum + width, 0))
  const folded = taskResourceGrid(TASK_COLUMNS, { workflow: false })
  expect(tracks(folded)[workflowIndex]).toBeLessThan(tracks(expanded)[workflowIndex] ?? 0)
  expect(folded.minInlineSize).toBeLessThanOrEqual(expanded.minInlineSize)
})

it('fits resource columns beside desktop navigation at 1440px and reserves room for status pills', () => {
  const columns = taskColumnsForCapabilities({ tokens: true, cost: true })
  const grid = taskResourceGrid(columns, {})
  // 1440px viewport less 324px navigation and project rail, 72px page gutters, and 2px table border.
  expect(grid.minInlineSize).toBeLessThanOrEqual(1042)
  expect(columns.find((column) => column.id === 'status')?.width).toBe('180px')
  expect(taskResourceGrid(columns, { branch: true }).minInlineSize).toBeLessThanOrEqual(1042)
})

it('reserves expanded header labels, chevrons and padding without exceeding the resource budget', () => {
  const columns = taskColumnsForCapabilities({ tokens: true, cost: true })
  const widths = Object.fromEntries(columns.map((column) => [column.id, Number.parseFloat(column.width ?? '0')]))
  // Chrome: Workflow label 62px + chevron 12px + gap 4px + button/cell padding 24px.
  expect(widths.workflow).toBeGreaterThanOrEqual(104)
  // Memory uses the compact Mem label: 33px + the same 40px of controls and padding.
  expect(widths.memory).toBeGreaterThanOrEqual(76)
  for (const branch of [false, true]) {
    expect(taskResourceGrid(columns, { branch }).minInlineSize).toBeLessThanOrEqual(1042)
  }
})


it('keeps full Changes counts in summary tables while budgeting compact Resource counts', () => {
  expect(unifiedTableColumns().find((column) => column.id === 'diff')?.width).toBe('84px')
  const columns = taskColumnsForCapabilities({ tokens: true, cost: true })
  const tracks = taskResourceGrid(columns, {})['--task-columns'].replace(/minmax\(([^,]+), 1fr\)/, '$1').split(' ')
  expect(tracks[columns.findIndex((column) => column.id === 'diff')]).toBe('70px')
})
