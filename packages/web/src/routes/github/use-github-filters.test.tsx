import type { ReactNode } from 'react'
import { act, renderHook } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { describe, expect, it, vi } from 'vitest'

import type { SearchParamsUpdate } from '@/lib/use-search-params-writer'

import type { GithubFilter } from './github-filter-names'
import { useGithubListFilters, type GithubFilterParam } from './use-github-filters'

// The hook reads the URL through `GithubFilterParam`, so the URL here is whatever the test says.

function filterParam(filter: GithubFilter | null, search: string, writeNarrows: (update: SearchParamsUpdate) => void): GithubFilterParam {
  const params = new URLSearchParams(search)
  return {
    fromPreview: false, rawFilterParam: filter, filter, activeFilter: filter ?? 'all', setFilterParam: () => {},
    narrows: search,
    url: { query: params.get('q') ?? '', labels: params.getAll('label') },
    writeNarrows,
  }
}

const wrapper = ({ children }: { children: ReactNode }) => <MemoryRouter initialEntries={['/github']}>{children}</MemoryRouter>
const filters = (filter: GithubFilter | null, search: string, writeNarrows = vi.fn<(update: SearchParamsUpdate) => void>()) =>
  renderHook(() => useGithubListFilters(filterParam(filter, search, writeNarrows)), { wrapper }).result

describe('useGithubListFilters', () => {
  it('counts text and labels as narrows, and a sidebar filter as filtering only', () => {
    expect(filters('all', '').current).toMatchObject({ narrowing: false, filtering: false })
    expect(filters('assigned', '').current).toMatchObject({ narrowing: false, filtering: true })
    expect(filters('all', 'label=bug').current).toMatchObject({ narrowing: true, filtering: true, labelFilter: ['bug'] })
    expect(filters(null, 'q=login').current).toMatchObject({ narrowing: true, filtering: true, query: 'login' })
  })

  it('reads no narrow from the assignee and board keys', () => {
    expect(filters('all', 'assignee=bob&board=P1').current).toMatchObject({ narrowing: false, filtering: false })
  })

  it('Clear filters removes the narrows and leaves the sidebar filter and other keys', () => {
    const writeNarrows = vi.fn<(update: SearchParamsUpdate) => void>()
    const result = filters('assigned', 'q=login&label=bug', writeNarrows)
    act(() => result.current.clearFilters())
    const update = writeNarrows.mock.calls.at(-1)?.[0]
    expect(update?.(new URLSearchParams('origin=direct&filter=assigned&q=login&label=bug')).toString()).toBe('origin=direct&filter=assigned')
    expect(result.current.query).toBe('')
  })
})
