import { cleanup, render } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { afterEach, expect, it } from 'vitest'

import { bundledNavigation } from '@/test/navigation.testkit'
import { SettingsSidebar } from './settings-sidebar'

afterEach(cleanup)

function scopesAt(entry: string, projectId: string | null, navigation = bundledNavigation()): (string | null)[] {
  render(
    <MemoryRouter initialEntries={[entry]}>
      <SettingsSidebar navigation={navigation} projectId={projectId} projectName={projectId === null ? null : 'Shop'} />
    </MemoryRouter>,
  )
  return [...document.querySelectorAll('[data-slot="settings-nav"]')].map((nav) => nav.getAttribute('data-scope'))
}

function workspaceLinks(): (string | null)[] {
  return [...document.querySelectorAll('[data-slot="settings-workspace-nav"] a')].map((link) => link.getAttribute('href'))
}

it('hides the project group on a global settings page and links the workspace pages (hearsay-tools/squawk#5163)', () => {
  expect(scopesAt('/settings/global/appearance', 'shop')).toEqual(['global'])
  expect(document.body.textContent).not.toContain('This project')
  expect(workspaceLinks()).toEqual(['/needs-you', '/working', '/finished', '/tools', '/hosts'])
})

it('keeps "This project" first on a project settings page, with no workspace group', () => {
  expect(scopesAt('/p/shop/settings/worktrees', 'shop')).toEqual(['project', 'global'])
  expect(workspaceLinks()).toEqual([])
})

it('shows only the global group without a project', () => {
  expect(scopesAt('/settings/global/appearance', null)).toEqual(['global'])
  expect(workspaceLinks()).toEqual(['/needs-you', '/working', '/finished', '/tools', '/hosts'])
})

it('keeps core Needs you, Working, and Finished links when plugin navigation is empty (hearsay-tools/squawk#5453)', () => {
  expect(scopesAt('/settings/global/appearance', null, [])).toEqual(['global'])
  expect(workspaceLinks()).toEqual(['/needs-you', '/working', '/finished', '/tools', '/hosts'])
})
