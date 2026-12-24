import { render, screen } from '@testing-library/react'
import { beforeAll, expect, it, vi } from 'vitest'

import { Dialog, DialogContent, DialogTitle } from '@/components/ui/dialog'

const closedByTest = vi.fn()
const leftMounted = vi.fn()

function OpenDialog({ title, onUnmountFocus }: { title: string; onUnmountFocus: () => void }) {
  return (
    <Dialog open>
      <DialogContent aria-describedby={undefined} onCloseAutoFocus={onUnmountFocus}>
        <DialogTitle>{title}</DialogTitle>
      </DialogContent>
    </Dialog>
  )
}

// Vitest runs a `beforeAll` cleanup after every `afterAll`, the shared setup's included, and before
// it tears jsdom down.
beforeAll(() => () => {
  expect(document.querySelectorAll('[role="dialog"]').length, 'dialogs still mounted at teardown').toBe(0)
  expect(closedByTest, 'the closed dialog still has a pending focus timer').toHaveBeenCalledOnce()
  expect(leftMounted, 'the unmounted dialog still has a pending focus timer').toHaveBeenCalledOnce()
})

it('settles a dialog its last test closes and one left mounted under fake timers', () => {
  render(<OpenDialog title="Left mounted" onUnmountFocus={leftMounted} />)
  const closed = render(<OpenDialog title="Closed by the test" onUnmountFocus={closedByTest} />)
  expect(screen.getByText('Closed by the test')).toBeTruthy()
  closed.unmount()
  expect(closedByTest).not.toHaveBeenCalled()
  vi.useFakeTimers()
})
