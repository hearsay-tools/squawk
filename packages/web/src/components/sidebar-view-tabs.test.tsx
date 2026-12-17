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

function renderTabs(activeTo: string | null, items = ALL_ITEMS) {
  return render(
    <MemoryRouter>
      <SidebarViewTabs items={items} activeTo={activeTo} />
    </MemoryRouter>,
  )
}

const nav = () => screen.getByRole('navigation', { name: 'Main' })
const rows = () => within(nav()).getAllByRole('link')

describe('SidebarViewTabs (hearsay-tools/squawk#5162)', () => {
  it('renders every available view as a labeled row in nav order, with no overflow menu', () => {
    renderTabs('/git')
    expect(rows().map(row => row.textContent)).toEqual([
      'Needs you', 'Working', 'Finished', 'Git', 'GitHub', 'Automations', 'Skills', 'Workflows', 'Reports', 'Settings',
    ])
    expect(within(nav()).queryByRole('button')).toBeNull()
    expect(nav().querySelector('[data-slot="view-tabs-overflow-active"]')).toBeNull()
  })

  it('drops gated views and keeps the rest as rows', () => {
    renderTabs('/needs-you', MINIMAL_ITEMS)
    expect(rows().map(row => row.textContent)).toEqual(['Needs you', 'Working', 'Finished', 'Git', 'Skills', 'Workflows', 'Settings'])
  })

  it('marks only the active row with aria-current and the selected fill', () => {
    renderTabs('/reports')
    const current = within(nav()).getAllByRole('link', { current: 'page' })
    expect(current.map(row => row.textContent)).toEqual(['Reports'])
    expect(current[0]?.className).toContain('bg-sidebar-row-selected')
    expect(within(nav()).getByRole('link', { name: 'Needs you' }).className).not.toContain('bg-sidebar-row-selected')
  })

  it('uses compact 28px rows on desktop and touch targets below md', () => {
    renderTabs(null)
    for (const row of rows()) {
      expect(row.className.split(' ')).toEqual(expect.arrayContaining(['h-7', 'max-md:min-h-tap', 'text-[13px]', 'hover:bg-sidebar-row-hover']))
      expect(row.querySelector('svg')?.getAttribute('class')).toContain('size-[15px]')
    }
  })

  it.each(['/', '/needs-you'])('shows a pending task count only on Needs you at %s', active => {
    renderTabs(active, visibleNavItems({ needsYou: 2 }))
    const count = nav().querySelector('[data-slot="count"]')
    expect(count?.textContent).toBe('2')
    expect(count?.className).toContain('text-pending')
    expect(count?.closest('a')?.getAttribute('href')).toBe('/needs-you')
    expect(nav().querySelector('[data-slot="nav-needs-you-dot"]')).toBeNull()
  })

  it.each([
    ['ArrowDown', 0, 1],
    ['ArrowRight', 0, 1],
    ['ArrowUp', 1, 0],
    ['ArrowLeft', 1, 0],
    ['ArrowUp', 0, 9],
    ['ArrowDown', 9, 0],
    ['Home', 4, 0],
    ['End', 4, 9],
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
