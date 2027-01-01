import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'

import { SavedOmpBanner } from './saved-omp-banner'

const state = vi.hoisted(() => ({ health: undefined as { savedOmp?: { projects: number; updatePlugin?: string } } | undefined }))
vi.mock('@/api/queries', () => ({ useHealth: () => ({ data: state.health }) }))

afterEach(() => {
  cleanup()
  localStorage.clear()
})

const banner = () => document.querySelector('[data-slot="saved-omp-banner"]')
function open(savedOmp?: { projects: number; updatePlugin?: string }) {
  cleanup()
  state.health = savedOmp === undefined ? {} : { savedOmp }
  return render(<SavedOmpBanner />)
}

it('shows nothing when health has no notice', () => {
  open()
  expect(banner()).toBeNull()
})

it('shows the install command, or the update command of an old plugin, as code', () => {
  open({ projects: 2 })
  expect(banner()?.textContent).toContain('2 projects use it')
  expect(banner()?.querySelector('code')?.textContent).toBe('hsq plugins install git+https://github.com/hearsay-tools/squawk-plugin-omp.git')
  open({ projects: 2, updatePlugin: 'omp' })
  expect(banner()?.querySelector('code')?.textContent).toBe('hsq plugins update omp')
})

it('keeps its own dismissed state, apart from the webhooks notice', () => {
  localStorage.setItem('hsq:saved-webhooks-dismissed', '5')
  open({ projects: 1 })
  fireEvent.click(screen.getByRole('button', { name: 'Dismiss the OMP notice' }))
  expect(banner()).toBeNull()
  open({ projects: 1 })
  expect(banner()).toBeNull()
  open({ projects: 2 })
  expect(banner()).not.toBeNull()
})

it('shows the update command after the install notice was dismissed, with and without a reload', () => {
  const view = open({ projects: 1 })
  fireEvent.click(screen.getByRole('button', { name: 'Dismiss the OMP notice' }))
  expect(banner()).toBeNull()
  state.health = { savedOmp: { projects: 1, updatePlugin: 'omp' } }
  view.rerender(<SavedOmpBanner />)
  expect(banner()?.textContent).toContain('hsq plugins update omp')
  open({ projects: 1, updatePlugin: 'omp' })
  expect(banner()?.textContent).toContain('hsq plugins update omp')
})
