import { QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { workspaceQueryKeys } from '@/api/queries'
import { createQueryClient } from '@/api/query-client'
import { AppearanceProvider, useAppearance } from '@/components/appearance-provider'
import { serveUiState } from '@/test/ui-state-server.testkit'
import { NotificationsField } from './notifications-section'

/**
 * Settings → Notifications (R6 Step 1.7): the toggle's persistence round-trip against a stubbed
 * ui-state API, enable-only permission requests, and the denied/unsupported degradations.
 * The trigger itself (what actually fires) is pinned in components/run-notifications.test.tsx.
 * Since step 3.5 this is a GLOBAL section: every read and write below is asserted against
 * `/api/v1/workspace/ui-state`, and a request to the per-repo `/api/v1/ui-state` gets no answer.
 */

/** A Notification stand-in with a controllable permission + requestPermission spy. */
function stubNotification(permission: NotificationPermission, answer: NotificationPermission = permission) {
  const requestPermission = vi.fn(async () => {
    ;(FakeNotification as unknown as { permission: string }).permission = answer
    return answer
  })
  function FakeNotification() {}
  ;(FakeNotification as unknown as { permission: string }).permission = permission
  ;(FakeNotification as unknown as { requestPermission: unknown }).requestPermission = requestPermission
  vi.stubGlobal('Notification', FakeNotification)
  return requestPermission
}

function renderSection() {
  const client = createQueryClient()
  render(
    <QueryClientProvider client={client}>
      <NotificationsField />
    </QueryClientProvider>,
  )
  return client
}

const NAME = { name: 'Notify when an agent needs you' }
const toggle = () => screen.getByRole('switch', NAME)
/** The switch appears once the stored value has been read. */
const loadedToggle = () => screen.findByRole('switch', NAME)
const checked = () => toggle().getAttribute('aria-checked')

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

describe('the notifications section', () => {
  it('is OFF by default — an empty ui-state renders the switch unchecked', async () => {
    serveUiState()
    stubNotification('default')
    renderSection()
    expect((await loadedToggle()).getAttribute('aria-checked')).toBe('false')
  })

  it('a persisted true checks the switch at boot — server truth wins', async () => {
    serveUiState({ notifications: { enabled: true } })
    stubNotification('granted')
    renderSection()
    expect((await loadedToggle()).getAttribute('aria-checked')).toBe('true')
  })

  it('enabling asks for permission (enable only!) and PUTs the additive notifications key', async () => {
    const server = serveUiState()
    const requestPermission = stubNotification('default', 'granted')
    renderSection()

    // Mounting alone must never prompt — that is the "on enable only" contract.
    const loaded = await loadedToggle()
    expect(requestPermission).not.toHaveBeenCalled()

    fireEvent.click(loaded)
    expect(checked()).toBe('true')
    expect(requestPermission).toHaveBeenCalledOnce()
    await waitFor(() => expect(server.puts).toEqual([{ notifications: { enabled: true } }]))
  })

  it('enabling with permission already granted does not re-ask', async () => {
    const server = serveUiState()
    const requestPermission = stubNotification('granted')
    renderSection()
    fireEvent.click(await loadedToggle())
    expect(requestPermission).not.toHaveBeenCalled()
    await waitFor(() => expect(server.puts).toEqual([{ notifications: { enabled: true } }]))
    // The write landed: the switch says so with a quiet cue, no toast.
    await waitFor(() => expect(document.querySelector('[data-slot="settings-saved-cue"]')?.textContent).toBe('Saved'))
  })

  it('permission denied degrades: the preference still persists and the section says the browser blocks delivery', async () => {
    const server = serveUiState()
    stubNotification('denied')
    renderSection()

    expect(document.querySelector('[data-slot="notifications-denied"]')).toBeNull()
    fireEvent.click(await loadedToggle())

    await waitFor(() => expect(server.puts).toEqual([{ notifications: { enabled: true } }]))
    expect(checked()).toBe('true')
    expect(document.querySelector('[data-slot="notifications-denied"]')?.textContent).toContain(
      'blocking notifications',
    )
  })

  it('a denial GIVEN AT the enable prompt surfaces the same warning', async () => {
    serveUiState()
    stubNotification('default', 'denied')
    renderSection()
    fireEvent.click(await loadedToggle())
    await waitFor(() =>
      expect(document.querySelector('[data-slot="notifications-denied"]')).not.toBeNull(),
    )
  })

  it('disabling PUTs enabled:false and never touches the permission API', async () => {
    const server = serveUiState({ notifications: { enabled: true } })
    const requestPermission = stubNotification('granted')
    renderSection()
    expect((await loadedToggle()).getAttribute('aria-checked')).toBe('true')

    fireEvent.click(toggle())
    expect(checked()).toBe('false')
    expect(requestPermission).not.toHaveBeenCalled()
    await waitFor(() => expect(server.puts).toEqual([{ notifications: { enabled: false } }]))
  })

  it('no Notification API at all: the switch is disabled and the section says so', async () => {
    serveUiState()
    vi.stubGlobal('Notification', undefined)
    renderSection()
    expect((await loadedToggle()).hasAttribute('disabled')).toBe(true)
    expect(
      document.querySelector('[data-slot="notifications-unsupported"]')?.textContent,
    ).toContain('does not support')
  })

  it('shows no switch until the stored value has been read', async () => {
    const answerRead = serveUiState({ notifications: { enabled: true } }).hold('GET')
    stubNotification('granted')
    renderSection()
    expect(screen.getByText('Loading notification settings…')).toBeTruthy()
    expect(screen.queryByRole('switch')).toBeNull()

    answerRead()
    expect((await loadedToggle()).getAttribute('aria-checked')).toBe('true')
  })

  it('a failed read says so and offers Retry instead of an off switch', async () => {
    const server = serveUiState({ notifications: { enabled: true } })
    server.status.GET = 403
    stubNotification('granted')
    renderSection()
    expect((await screen.findByRole('alert')).textContent).toContain('Notification settings did not load')
    expect(screen.queryByRole('switch')).toBeNull()

    server.status.GET = 200
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    expect((await loadedToggle()).getAttribute('aria-checked')).toBe('true')
  })

  it('a failed write returns the switch to the stored value and shows no Saved cue', async () => {
    const server = serveUiState()
    server.status.PUT = 500
    const answerWrite = server.hold('PUT')
    stubNotification('granted')
    renderSection()
    fireEvent.click(await loadedToggle())
    await waitFor(() => expect(server.puts).toHaveLength(1))
    expect(checked()).toBe('true')

    answerWrite()
    await waitFor(() => expect(checked()).toBe('false'))
    expect(document.querySelector('[data-slot="settings-saved-cue"]')?.textContent).toBe('')
  })

  it('a read from before the write that answers after it does not undo the change', async () => {
    const server = serveUiState()
    stubNotification('granted')
    const client = renderSection()
    await loadedToggle()
    const answerRead = server.hold('GET')
    act(() => void client.invalidateQueries({ queryKey: workspaceQueryKeys.uiState }))
    await waitFor(() => expect(server.reads).toBe(2))

    fireEvent.click(toggle())
    await waitFor(() =>
      expect(document.querySelector('[data-slot="settings-saved-cue"]')?.textContent).toBe('Saved'))
    await act(async () => answerRead())
    await waitFor(() => expect(client.isFetching()).toBe(0))
    expect(client.getQueryData(workspaceQueryKeys.uiState)).toEqual({ notifications: { enabled: true } })
    expect(checked()).toBe('true')
  })
  it('an appearance write with no answer yet does not hold this one back, and its late answer does not undo it', async () => {
    const server = serveUiState()
    stubNotification('granted')
    function Compact() {
      const { setDensity } = useAppearance()
      return <button type="button" onClick={() => void setDensity('compact')}>Compact</button>
    }
    const client = createQueryClient()
    render(
      <QueryClientProvider client={client}>
        <AppearanceProvider>
          <Compact />
          <NotificationsField />
        </AppearanceProvider>
      </QueryClientProvider>,
    )
    await loadedToggle()
    const answerAppearance = server.hold('PUT')
    fireEvent.click(screen.getByRole('button', { name: 'Compact' }))
    await waitFor(() => expect(server.puts).toHaveLength(1))

    server.hold('PUT')()
    fireEvent.click(toggle())
    const stored = () => client.getQueryData(workspaceQueryKeys.uiState)
    await waitFor(() => expect(stored()).toEqual(server.file))
    expect(server.file).toMatchObject({ notifications: { enabled: true } })

    answerAppearance()
    await waitFor(() => expect(stored()).toMatchObject({ appearance: { density: 'compact' } }))
    expect(stored()).toMatchObject({ notifications: { enabled: true } })
    expect(checked()).toBe('true')
  })
})
