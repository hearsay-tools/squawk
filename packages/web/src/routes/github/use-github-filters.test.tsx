import type { ReactNode } from 'react'
import { renderHook } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { describe, expect, it, vi } from 'vitest'
import type { GithubData } from '@open-mercato/cezar-api-client'

import type { SearchParamsUpdate } from '@/lib/use-search-params-writer'

import { GITHUB } from './github.testkit'
import { useGithubListFilters, type GithubFilterParam } from './use-github-filters'

// The router lands a URL write in a transition, so a payload can render before the write does.
// The URL here changes only when the test says so: the write that drops a stale board stays
// pending while the next payload renders (hearsay-tools/squawk#4528).

const BOARD = { id: 'P1', title: 'Delivery', url: 'https://github.com/users/acme/projects/1' }
const linked: GithubData = { ...GITHUB, projects: [BOARD] }
const unlinked: GithubData = { ...GITHUB, projects: undefined }

function filterParam(board: string, writeNarrows: (update: SearchParamsUpdate) => void): GithubFilterParam {
  return {
    rawFilterParam: 'all', filter: 'all', activeFilter: 'all', setFilterParam: () => {},
    narrows: board === '' ? '' : `board=${board}`,
    url: { query: '', labels: [], assignees: [], board },
    writeNarrows,
  }
}

const wrapper = ({ children }: { children: ReactNode }) => <MemoryRouter initialEntries={['/github']}>{children}</MemoryRouter>

describe('the board narrow', () => {
  it('keeps a stale board dropped while its URL removal is still on its way', () => {
    const writeNarrows = vi.fn<(update: SearchParamsUpdate) => void>()
    const { result, rerender } = renderHook(
      ({ gh, board }: { gh: GithubData; board: string }) => useGithubListFilters('issues', gh, filterParam(board, writeNarrows)),
      { wrapper, initialProps: { gh: linked, board: 'P1' } },
    )
    expect(result.current.activeProject).toBe('P1')

    rerender({ gh: unlinked, board: 'P1' })
    expect(result.current.activeProject).toBe('')
    const removal = writeNarrows.mock.calls.at(-1)?.[0]
    expect(removal?.(new URLSearchParams('filter=all&board=P1')).toString()).toBe('filter=all')

    // The next refresh links the board again before the router lands the removal.
    rerender({ gh: linked, board: 'P1' })
    expect(result.current.activeProject).toBe('')

    // The removal lands; choosing the board again applies it.
    rerender({ gh: linked, board: '' })
    expect(result.current.activeProject).toBe('')
    rerender({ gh: linked, board: 'P1' })
    expect(result.current.activeProject).toBe('P1')
  })
})
