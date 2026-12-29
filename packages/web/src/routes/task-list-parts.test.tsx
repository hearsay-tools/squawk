import { PageShellHeader } from '@/components/page-shell'
import { unifiedTableColumns } from '@/lib/task-columns'
import { cleanup, fireEvent, render, renderHook, screen, within } from '@testing-library/react'
import { useState } from 'react'
import { hasUnsavedPageInput, trackTyping } from '@/lib/version-reload'
import { MemoryRouter } from 'react-router'
import { afterEach, describe, expect, it, onTestFinished } from 'vitest'
import { TaskControlStrip, TaskColumnsPopover, taskListHeader, useTaskHeaderScope } from './task-list-parts'

afterEach(cleanup)

function Harness({ initial }: { initial: string }) {
  const [query, setQuery] = useState(initial)
  return (
    <MemoryRouter>
      <TaskControlStrip
        query={query}
        onQueryChange={setQuery}
        searchPlaceholder="Search tasks"
        searchLabel="Search tasks"
        origin="all"
        originCounts={{ all: 0, direct: 0 }}
        taskFilters={[]}
        onOriginChange={() => {}}
        columns={[]}
        expandedColumns={{} as never}
        columnsPending={false}
        onToggleColumn={() => {}}
        groupLabels={[]}
        onSetAllFolds={() => {}}
      />
    </MemoryRouter>
  )
}

describe('TaskControlStrip search clear button', () => {
  it('is absent while the query is empty', () => {
    render(<Harness initial="" />)
    expect(screen.queryByRole('button', { name: 'Clear search' })).toBeNull()
  })

  it('clears the query and returns focus to the input', () => {
    render(<Harness initial="deploy" />)
    const input = screen.getByRole('textbox', { name: 'Search tasks' }) as HTMLInputElement
    const clear = screen.getByRole('button', { name: 'Clear search' })
    expect(clear.className).toContain('size-tap')
    fireEvent.click(clear)
    expect(input.value).toBe('')
    expect(document.activeElement).toBe(input)
    expect(screen.queryByRole('button', { name: 'Clear search' })).toBeNull()
  })
})

it('counts a task search as nothing to lose', () => {
  onTestFinished(trackTyping())
  render(<Harness initial="" />)
  fireEvent.input(screen.getByRole('textbox', { name: 'Search tasks' }), { target: { value: 'deploy' } })
  expect(screen.getByRole('button', { name: 'Clear search' })).toBeTruthy()
  expect(hasUnsavedPageInput()).toBe(false)
})

describe('TaskColumnsPopover', () => {
  it('uses table labels and reflects auto-hidden references without changing the saved choice', () => {
    const props = { columns: unifiedTableColumns(), expandedColumns: {}, columnsPending: false, onToggleColumn: () => {} }
    const { rerender } = render(<TaskColumnsPopover {...props} showReferences={false} />)
    fireEvent.click(screen.getByRole('button', { name: 'Columns' }))
    expect(screen.getByRole('checkbox', { name: 'Changes' })).not.toBeNull()
    expect(screen.queryByRole('checkbox', { name: 'Diff' })).toBeNull()
    const reference = screen.getByRole('checkbox', { name: /Reference/ }) as HTMLInputElement
    expect(reference.checked).toBe(false)
    expect(reference.disabled).toBe(true)
    expect(screen.getByText('(no references)')).not.toBeNull()
    rerender(<TaskColumnsPopover {...props} showReferences />)
    expect(reference.checked).toBe(true)
    expect(reference.disabled).toBe(false)
    rerender(<TaskColumnsPopover {...props} expandedColumns={{ reference: false }} showReferences />)
    expect(reference.checked).toBe(false)
  })
})

describe('taskListHeader scope (hearsay-tools/squawk#4948)', () => {
  it('mounts the archive status row when the scope is ready', () => {
    const header = taskListHeader({ ready: true, status: <span>Archived 2</span> })
    render(<PageShellHeader title="Finished" {...header} />)
    const banner = screen.getByRole('banner')
    expect(within(banner).getByRole('heading', { level: 1, name: 'Finished' })).not.toBeNull()
    expect(banner.querySelector('[data-slot="tasks-header-status"]')?.textContent).toBe('Archived 2')
  })

  it("holds a placeholder of the row's height instead of the archive status while the scope is pending", () => {
    const header = taskListHeader({ ready: false, status: <span>Archived 2</span> })
    render(<>{header.headerExtra}</>)
    const status = document.querySelector('[data-slot="tasks-header-status"]')!
    expect(status.getAttribute('aria-busy')).toBe('true')
    expect(status.textContent).toBe('')
    expect(status.className.split(' ')).toEqual(expect.arrayContaining(['min-h-tap', 'md:min-h-8']))
  })
})

describe('useTaskHeaderScope', () => {
  it('keeps a label that arrives after the archive status mounted out, until the header mounts again', () => {
    const { result, rerender, unmount } = renderHook(
      ({ scope }: { scope: string | null }) => useTaskHeaderScope(scope, false),
      { initialProps: { scope: null as string | null } },
    )
    expect(result.current).toEqual({ scope: undefined, ready: true })
    // The label arrives after the archive status mounted without one: it would move it, so it stays out.
    rerender({ scope: '2 projects' })
    expect(result.current).toEqual({ scope: undefined, ready: true })
    // An error view has no header; the retry mounts it again, with the label.
    unmount()
    expect(renderHook(() => useTaskHeaderScope('2 projects', false)).result.current)
      .toEqual({ scope: '2 projects', ready: true })
  })
})
