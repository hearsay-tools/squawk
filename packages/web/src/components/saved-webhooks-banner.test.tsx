import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'

import { SavedWebhooksBanner } from './saved-webhooks-banner'

const state = vi.hoisted(() => ({ health: undefined as { savedWebhookProjects?: number } | undefined }))
vi.mock('@/api/queries', () => ({ useHealth: () => ({ data: state.health }) }))

afterEach(() => {
  cleanup()
  localStorage.clear()
  vi.restoreAllMocks()
})

const banner = () => document.querySelector('[data-slot="saved-webhooks-banner"]')
/** A page load with this health: the browser storage stays, the component state does not. */
function open(savedWebhookProjects?: number) {
  cleanup()
  state.health = savedWebhookProjects === undefined ? {} : { savedWebhookProjects }
  return render(<SavedWebhooksBanner />)
}
const dismiss = () => fireEvent.click(screen.getByRole('button', { name: /^Dismiss/ }))

it('shows nothing before health answers and when health names no project', () => {
  state.health = undefined
  render(<SavedWebhooksBanner />)
  expect(banner()).toBeNull()
  open()
  expect(banner()).toBeNull()
})

it('shows the notice with the install command as code', () => {
  open(2)
  expect(banner()?.textContent).toContain('2 projects have saved webhooks')
  expect(banner()?.querySelector('code')?.textContent).toBe('hsq plugins install @hearsay-tools/squawk-plugin-webhooks')
})

it('stays hidden after Dismiss until the number of projects grows', () => {
  open(1)
  dismiss()
  expect(banner()).toBeNull()
  open(1)
  expect(banner()).toBeNull()
  open(2)
  expect(banner()).not.toBeNull()
})

it.each([[1, 2], [undefined, 1]])('after a drop from 2 projects to %s, shows again at %s', (lower, higher) => {
  open(2)
  dismiss()
  open(lower)
  expect(banner()).toBeNull()
  open(higher)
  expect(banner()).not.toBeNull()
})

it('keeps the dismissed state while health has no answer yet', () => {
  open(1)
  dismiss()
  cleanup()
  state.health = undefined
  render(<SavedWebhooksBanner />)
  open(1)
  expect(banner()).toBeNull()
})

it('hides for this page load when the browser refuses storage', () => {
  vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('refused') })
  vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => { throw new Error('refused') })
  open(1)
  dismiss()
  expect(banner()).toBeNull()
})
