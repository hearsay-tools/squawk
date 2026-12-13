import { QueryClientProvider } from '@tanstack/react-query'
import { cleanup, render } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { afterEach, expect, it } from 'vitest'

import { createQueryClient } from '@/api/query-client'
import { BUNDLED_FEATURE_CAPABILITIES, seedHealthCapabilities } from '@/test/capabilities.testkit'
import { SettingsSidebar } from './settings-sidebar'

afterEach(cleanup)

function scopesAt(entry: string, projectId: string | null, capabilities: object = BUNDLED_FEATURE_CAPABILITIES): (string | null)[] {
  const client = seedHealthCapabilities(createQueryClient(), capabilities)
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[entry]}>
        <SettingsSidebar projectId={projectId} projectName={projectId === null ? null : 'Shop'} />
      </MemoryRouter>
    </QueryClientProvider>,
  )
  return [...document.querySelectorAll('[data-slot="settings-nav"]')].map((nav) => nav.getAttribute('data-scope'))
}

function workspaceLinks(): (string | null)[] {
  return [...document.querySelectorAll('[data-slot="settings-workspace-nav"] a')].map((link) => link.getAttribute('href'))
}

it('hides the project group on a global settings page and links the workspace pages (hearsay-tools/squawk#5163)', () => {
  expect(scopesAt('/settings/global/appearance', 'shop')).toEqual(['global'])
  expect(document.body.textContent).not.toContain('This project')
  expect(workspaceLinks()).toEqual(['/tasks', '/activity', '/tools'])
})

it('keeps "This project" first on a project settings page, with no workspace group', () => {
  expect(scopesAt('/p/shop/settings/worktrees', 'shop')).toEqual(['project', 'global'])
  expect(workspaceLinks()).toEqual([])
})

it('shows only the global group without a project', () => {
  expect(scopesAt('/settings/global/appearance', null)).toEqual(['global'])
  expect(workspaceLinks()).toEqual(['/tasks', '/activity', '/tools'])
})

it('drops All activity once health says the Activity feature is absent (hearsay-tools/squawk#5313)', () => {
  const { activity: _activity, ...withoutActivity } = BUNDLED_FEATURE_CAPABILITIES
  expect(scopesAt('/settings/global/appearance', null, withoutActivity)).toEqual(['global'])
  expect(workspaceLinks()).toEqual(['/tasks', '/tools'])
})
