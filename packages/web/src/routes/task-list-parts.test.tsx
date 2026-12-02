import { unifiedTableColumns } from '@/lib/task-columns'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { useState } from 'react'
import { MemoryRouter } from 'react-router'
import { afterEach, describe, expect, it } from 'vitest'
import { TaskControlStrip, TaskColumnsPopover, TaskHeaderStatus } from './task-list-parts'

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
        origin={'all' as never}
        originCounts={{ all: 0, manual: 0, automation: 0 } as never}
        automations={false}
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

describe('TaskHeaderStatus separator', () => {
  const separator = () => document.querySelector('[data-slot="tasks-scope-separator"]')

  it('draws the dot after the scope, between the scope and the tabs, never before it', () => {
    render(<TaskHeaderStatus scope="2 projects"><span>tabs</span></TaskHeaderStatus>)
    const scope = document.querySelector('[data-slot="tasks-project-scope"]')
    expect(scope?.nextElementSibling).toBe(separator())
    expect(scope?.previousElementSibling).toBeNull()
    expect(scope?.parentElement?.className).toContain('whitespace-nowrap')
  })

  it('draws no dot when nothing follows the scope', () => {
    render(<TaskHeaderStatus scope="2 projects">{null}</TaskHeaderStatus>)
    expect(separator()).toBeNull()
  })
})
