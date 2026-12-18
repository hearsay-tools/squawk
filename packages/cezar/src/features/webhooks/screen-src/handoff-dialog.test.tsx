import { cleanup, fireEvent, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { renderWithCockpitKit } from '@hearsay-tools/squawk/cockpit-kit/test'
import { HandoffDialog } from './handoff-dialog.tsx'

afterEach(cleanup)

function mount(mode: 'handoff' | 'note', refused = false) {
  const onClose = vi.fn()
  const onPluginApi = vi.fn(() => refused ? Response.json({ error: 'No task webhook' }, { status: 400 }) : { notify: true })
  const payload = { mode, names: 'Team bot', destinations: 'Team bot: bot.example/hooks/cez' }
  const view = renderWithCockpitKit(<HandoffDialog projectId="demo" runId="r1" payload={payload} onClose={onClose} />, { projectId: 'demo', onPluginApi })
  return { ...view, onClose, onPluginApi }
}

it.each(['handoff', 'note'] as const)('sends a trimmed %s to the webhook only and closes on success', async mode => {
  const { onClose, onPluginApi, unmount } = mount(mode)
  const description = document.querySelector('[data-slot="dialog-description"]')
  expect(description?.textContent).not.toContain('bot.example')
  expect(description?.querySelector('[data-webhook-destination]')?.getAttribute('title')).toBe('Team bot: bot.example/hooks/cez')
  expect(screen.getByText(/not to the agent/)).toBeTruthy()
  const submit = screen.getByRole('button', { name: mode === 'note' ? 'Send note' : 'Hand off' })
  expect(submit.hasAttribute('disabled')).toBe(mode === 'note')
  fireEvent.change(screen.getByLabelText('Note'), { target: { value: '  Take over from here  ' } })
  fireEvent.click(submit)
  await waitFor(() => expect(onClose).toHaveBeenCalledOnce())
  expect(onPluginApi).toHaveBeenCalledWith(expect.objectContaining({
    url: expect.stringMatching(/\/runs\/r1\/notify$/), method: 'POST', body: { notify: true, message: 'Take over from here' },
  }))
  unmount()
  mount(mode)
  expect((screen.getByLabelText('Note') as HTMLTextAreaElement).value).toBe('')
})

it('hands off without a note', async () => {
  const { onPluginApi, onClose } = mount('handoff')
  fireEvent.click(screen.getByRole('button', { name: 'Hand off' }))
  await waitFor(() => expect(onClose).toHaveBeenCalledOnce())
  expect(onPluginApi).toHaveBeenCalledWith(expect.objectContaining({ body: { notify: true } }))
})

it('keeps the note available for retry on refusal', async () => {
  const { onClose } = mount('note', true)
  const submit = screen.getByRole('button', { name: 'Send note' })
  fireEvent.change(screen.getByLabelText('Note'), { target: { value: 'PR is green' } })
  fireEvent.click(submit)
  await waitFor(() => expect(submit.hasAttribute('disabled')).toBe(false))
  expect((screen.getByLabelText('Note') as HTMLTextAreaElement).value).toBe('PR is green')
  expect(onClose).not.toHaveBeenCalled()
})
