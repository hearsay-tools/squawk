import { cleanup, render } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { afterEach, expect, it } from 'vitest'

import { SettingsSidebar } from './settings-sidebar'

afterEach(cleanup)

function scopesAt(entry: string, projectId: string | null): (string | null)[] {
  render(
    <MemoryRouter initialEntries={[entry]}>
      <SettingsSidebar projectId={projectId} projectName={projectId === null ? null : 'Shop'} />
    </MemoryRouter>,
  )
  return [...document.querySelectorAll('[data-slot="settings-nav"]')].map((nav) => nav.getAttribute('data-scope'))
}

it('leads with the global group on a global settings page (hearsay-tools/squawk#4934)', () => {
  expect(scopesAt('/settings/global/appearance', 'shop')).toEqual(['global', 'project'])
})

it('keeps "This project" first on a project settings page', () => {
  expect(scopesAt('/p/shop/settings/worktrees', 'shop')).toEqual(['project', 'global'])
})

it('shows only the global group without a project', () => {
  expect(scopesAt('/settings/global/appearance', null)).toEqual(['global'])
})
