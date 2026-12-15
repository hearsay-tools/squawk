import { initHostContext, resetHostContextForTests } from '@/lib/host-context'
import { bundledNavigation } from '@/test/navigation.testkit'
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { afterEach, describe, expect, it } from 'vitest'

import { visibleNavItems } from './nav-items'
import { SidebarViewTabs } from './sidebar-view-tabs'

const ALL_ITEMS = visibleNavItems({ forge: true, navigation: bundledNavigation() })
const MINIMAL_ITEMS = visibleNavItems({ forge: false, navigation: bundledNavigation({ automations: false, reports: false }) })

afterEach(cleanup)

function renderTabs(activeTo: string | null, items = ALL_ITEMS, needsYou = false) {
  return render(
    <MemoryRouter>
      <SidebarViewTabs items={items} activeTo={activeTo} needsYou={needsYou} />
    </MemoryRouter>,
  )
}

const nav = () => screen.getByRole('navigation', { name: 'Main' })
const rows = () => within(nav()).getAllByRole('link')

describe('SidebarViewTabs (hearsay-tools/squawk#5162)', () => {
  it('renders every available view as a labeled row in nav order, with no overflow menu', () => {
    renderTabs('/git')
    expect(rows().map(row => row.textContent)).toEqual([
      'Tasks', 'Activity', 'Git', 'GitHub', 'Automations', 'Skills', 'Workflows', 'Reports', 'Settings',
    ])
    expect(within(nav()).queryByRole('button')).toBeNull()
    expect(nav().querySelector('[data-slot="view-tabs-overflow-active"]')).toBeNull()
  })

  it('drops gated views and keeps the rest as rows', () => {
    renderTabs('/', MINIMAL_ITEMS)
    expect(rows().map(row => row.textContent)).toEqual(['Tasks', 'Activity', 'Git', 'Skills', 'Workflows', 'Settings'])
  })

  it('marks only the active row with aria-current and the selected fill', () => {
    renderTabs('/reports')
    const current = within(nav()).getAllByRole('link', { current: 'page' })
    expect(current.map(row => row.textContent)).toEqual(['Reports'])
    expect(current[0]?.className).toContain('bg-sidebar-row-selected')
    expect(within(nav()).getByRole('link', { name: 'Tasks' }).className).not.toContain('bg-sidebar-row-selected')
  })

  it('uses compact 28px rows on desktop and touch targets below md', () => {
    renderTabs(null)
    for (const row of rows()) {
      expect(row.className.split(' ')).toEqual(expect.arrayContaining(['h-7', 'max-md:min-h-tap', 'text-[13px]', 'hover:bg-sidebar-row-hover']))
      expect(row.querySelector('svg')?.getAttribute('class')).toContain('size-[15px]')
    }
  })

  it('shows the needs-you dot on Tasks only while Tasks is inactive', () => {
    renderTabs('/activity', ALL_ITEMS, true)
    const dot = nav().querySelector('[data-slot="nav-needs-you-dot"]')
    expect(dot?.closest('a')?.getAttribute('aria-label')).toBe('Tasks')
    cleanup()
    renderTabs('/', ALL_ITEMS, true)
    expect(nav().querySelector('[data-slot="nav-needs-you-dot"]')).toBeNull()
  })

  it.each([
    ['ArrowDown', 0, 1],
    ['ArrowRight', 0, 1],
    ['ArrowUp', 1, 0],
    ['ArrowLeft', 1, 0],
    ['ArrowUp', 0, 8],
    ['ArrowDown', 8, 0],
    ['Home', 4, 0],
    ['End', 4, 8],
  ])('moves focus with %s from row %i to row %i', (key, from, to) => {
    renderTabs('/')
    const links = rows()
    links[from]!.focus()
    fireEvent.keyDown(links[from]!, { key })
    expect(document.activeElement).toBe(links[to])
  })

  it('ignores other keys', () => {
    renderTabs('/')
    const links = rows()
    links[2]!.focus()
    fireEvent.keyDown(links[2]!, { key: 'a' })
    expect(document.activeElement).toBe(links[2])
  })
})

it('opens a literal handler on the owning host without a project prefix or opener', () => {
  initHostContext({ pathname: '/h/other/p/demo/' })
  try {
    renderTabs(null, visibleNavItems({ navigation: [{ id: 'help', scope: 'project', label: '<Help>', icon: 'missing', order: 12, target: { kind: 'route', path: '/api/v1/help' } }] }))
    const link = screen.getByRole('link', { name: '<Help>' })
    expect(link.getAttribute('href')).toBe('/api/v1/hosts/other/api/v1/help')
    expect(link.getAttribute('target')).toBe('_blank')
    expect(link.getAttribute('rel')).toContain('noopener')
    expect(link.querySelector('svg')).not.toBeNull()
  } finally {
    resetHostContextForTests()
  }
})
