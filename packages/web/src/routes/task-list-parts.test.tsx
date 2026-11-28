import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { useState } from 'react'
import { MemoryRouter } from 'react-router'
import { afterEach, describe, expect, it } from 'vitest'
import { TaskControlStrip } from './task-list-parts'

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
    expect(clear.className).toContain('size-11')
    fireEvent.click(clear)
    expect(input.value).toBe('')
    expect(document.activeElement).toBe(input)
    expect(screen.queryByRole('button', { name: 'Clear search' })).toBeNull()
  })
})
