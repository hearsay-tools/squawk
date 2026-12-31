// @vitest-environment node

import { describe, expect, it } from 'vitest'

import {
  isColumnExpanded,
  normalizeExpandedColumns,
  TASK_COLUMNS,
  taskColumnsForCapabilities,
  toggleExpandedColumn,
} from './task-columns'

describe('TASK_COLUMNS', () => {
  it('keeps a stable order with Squawk, Status and Task fixed first', () => {
    expect(TASK_COLUMNS.map((column) => column.id)).toEqual([
      'squawk',
      'status',
      'task',
      'runner',
      'workflow',
      'branch',
      'diff',
      'reference',
      'usage',
      'tokens',
      'cost',
      'cpu',
      'memory',
      'started',
    ])
    expect(TASK_COLUMNS.slice(0, 3).map((column) => column.canFold)).toEqual([false, false, false])
  })

  it('gives Task the widest column', () => {
    const width = (id: string) => Number.parseFloat(TASK_COLUMNS.find((column) => column.id === id)?.width ?? '0')
    for (const column of TASK_COLUMNS) {
      if (column.id !== 'task') expect(width(column.id), column.id).toBeLessThan(width('task'))
    }
  })

  it('folds only Runner and Branch by default', () => {
    const normalized = normalizeExpandedColumns(undefined)
    expect(
      Object.fromEntries(TASK_COLUMNS.map((column) => [column.id, isColumnExpanded(column.id, normalized)])),
    ).toEqual({
      squawk: true,
      status: true,
      task: true,
      runner: false,
      workflow: true,
      branch: false,
      diff: true,
      reference: true,
      usage: true,
      tokens: true,
      cost: true,
      cpu: true,
      memory: true,
      started: true,
    })
  })

  it('uses stored foldable overrides but ignores Status, Task, unknown ids, and malformed values', () => {
    const normalized = normalizeExpandedColumns({
      workflow: false,
      branch: true,
      status: false,
      task: false,
      future: false,
      cpu: 'no',
    })
    expect(normalized).toEqual({ workflow: false, branch: true })
    expect(isColumnExpanded('status', normalized)).toBe(true)
    expect(isColumnExpanded('task', normalized)).toBe(true)
    expect(isColumnExpanded('workflow', normalized)).toBe(false)
    expect(isColumnExpanded('branch', normalized)).toBe(true)
    expect(isColumnExpanded('cpu', normalized)).toBe(true)
    expect(normalizeExpandedColumns(null)).toEqual({})
    expect(normalizeExpandedColumns([])).toEqual({})
  })

  it('toggles immutably, preserves valid future ids, and refuses fixed columns', () => {
    const raw = { branch: false, future: true, malformed: 'drop-me' }
    const next = toggleExpandedColumn(raw, 'branch')
    expect(next).toEqual({ branch: true, future: true })
    expect(raw).toEqual({ branch: false, future: true, malformed: 'drop-me' })
    expect(toggleExpandedColumn(raw, 'status')).toEqual({ branch: false, future: true })
  })

  it('removes capability-hidden metrics without changing the saved registry', () => {
    expect(taskColumnsForCapabilities({ tokens: false, cost: true }).map((column) => column.id)).toEqual([
      'squawk',
      'status',
      'task',
      'workflow',
      'branch',
      'diff',
      'reference',
      'cost',
      'cpu',
      'memory',
      'started',
    ])
    expect(TASK_COLUMNS.map((column) => column.id)).toContain('tokens')
  })
})

describe('right-edge column widths', () => {
  // Header labels are 12px uppercase with 0.04em tracking, about 8.2px a letter: a track narrower
  // than its label lets the right-aligned label spill into its left neighbour (USAGESTARTED).
  it.each([
    ['squawk', 'SQUAWK'],
    ['usage', 'USAGE'],
    ['started', 'STARTED'],
  ] as const)('keeps the %s track wider than its %s label', (id, label) => {
    const column = TASK_COLUMNS.find((item) => item.id === id)
    expect(Number.parseFloat(column?.width ?? '0')).toBeGreaterThanOrEqual(label.length * 8.2)
  })
})
