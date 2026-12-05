import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { FeatureAvailability } from '@/lib/capabilities'
import { TaskAccessControls } from './task-access-controls'

beforeEach(() => {
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

describe('TaskAccessControls capability gating (hearsay-tools/squawk#4810)', () => {
  it('renders both switches by default and keeps the Workers label (P6)', () => {
    const onChange = vi.fn()
    render(<TaskAccessControls allowWorkers allowMessaging onChange={onChange} />)

    expect(screen.getByRole('group', { name: 'Task access' })).toBeTruthy()
    const workers = screen.getByRole('switch', { name: 'Allow Squawk workers' })
    const messaging = screen.getByRole('switch', { name: 'Allow task messaging' })
    expect(workers.getAttribute('aria-checked')).toBe('true')
    expect(messaging.getAttribute('aria-checked')).toBe('true')

    fireEvent.click(workers)
    expect(onChange).toHaveBeenCalledWith({ allowWorkers: false })
    fireEvent.click(messaging)
    expect(onChange).toHaveBeenCalledWith({ allowMessaging: false })
  })

  it.each<{
    label: string
    workers: FeatureAvailability
    conversations: FeatureAvailability
    showWorkers: boolean
    showMessaging: boolean
    showGroup: boolean
  }>([
    { label: 'both available', workers: 'available', conversations: 'available', showWorkers: true, showMessaging: true, showGroup: true },
    { label: 'workers absent alone', workers: 'absent', conversations: 'available', showWorkers: false, showMessaging: true, showGroup: true },
    { label: 'conversations absent alone', workers: 'available', conversations: 'absent', showWorkers: true, showMessaging: false, showGroup: true },
    { label: 'both absent', workers: 'absent', conversations: 'absent', showWorkers: false, showMessaging: false, showGroup: false },
    { label: 'workers unknown alone (no flash before health settles)', workers: 'unknown', conversations: 'available', showWorkers: false, showMessaging: true, showGroup: true },
    { label: 'conversations unknown alone (no flash before health settles)', workers: 'available', conversations: 'unknown', showWorkers: true, showMessaging: false, showGroup: true },
    { label: 'both unknown', workers: 'unknown', conversations: 'unknown', showWorkers: false, showMessaging: false, showGroup: false },
    { label: 'workers unknown and conversations absent', workers: 'unknown', conversations: 'absent', showWorkers: false, showMessaging: false, showGroup: false },
    { label: 'workers absent and conversations unknown', workers: 'absent', conversations: 'unknown', showWorkers: false, showMessaging: false, showGroup: false },
  ])('$label', ({ workers, conversations, showWorkers, showMessaging, showGroup }) => {
    const onChange = vi.fn()
    const { container } = render(
      <TaskAccessControls
        embedded
        allowWorkers={false}
        allowMessaging={false}
        workers={workers}
        conversations={conversations}
        onChange={onChange}
      />,
    )

    if (showGroup) {
      expect(screen.getByRole('group', { name: 'Task access' })).toBeTruthy()
      expect(container.querySelector('[data-slot="task-access-controls"]')).not.toBeNull()
    } else {
      expect(screen.queryByRole('group', { name: 'Task access' })).toBeNull()
      expect(container.querySelector('[data-slot="task-access-controls"]')).toBeNull()
      expect(container.innerHTML).toBe('')
    }

    const workersSwitch = screen.queryByRole('switch', { name: 'Allow Squawk workers' })
    const messagingSwitch = screen.queryByRole('switch', { name: 'Allow task messaging' })
    expect(workersSwitch !== null).toBe(showWorkers)
    expect(messagingSwitch !== null).toBe(showMessaging)

    // Hiding a switch never mutates the caller's stored grant.
    expect(onChange).not.toHaveBeenCalled()

    if (workersSwitch) {
      expect(workersSwitch.getAttribute('aria-checked')).toBe('false')
      fireEvent.click(workersSwitch)
      expect(onChange).toHaveBeenCalledWith({ allowWorkers: true })
    }
    if (messagingSwitch) {
      expect(messagingSwitch.getAttribute('aria-checked')).toBe('false')
      fireEvent.click(messagingSwitch)
      expect(onChange).toHaveBeenCalledWith({ allowMessaging: true })
    }
  })
})
