import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, expect, it } from 'vitest'

import { CompletionControls } from '@/components/completion-controls'

afterEach(cleanup)

/** What a screen reader says of each switch: a plugin page can give its own reason. */
it.each([
  ['the given reason', 'Only the owner can change this.', 'Only the owner can change this.'],
  ['the standard text without a reason', undefined, 'Unavailable while saving these settings.'],
])('says %s while the controls are off', (_name, disabledReason, text) => {
  render(<CompletionControls embedded archiveWhenDone={false} autoMergePr={false} onChange={() => {}} disabled {...(disabledReason ? { disabledReason } : {})} />)
  for (const name of ['Archive when Done', 'Auto-merge PR']) {
    const control = screen.getByRole('switch', { name })
    expect(document.getElementById(control.getAttribute('aria-describedby')!)?.textContent).toBe(text)
  }
})
