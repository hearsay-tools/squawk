import { fireEvent, screen, waitFor } from '@testing-library/react'

/**
 * The Default runner control is a dropdown (hearsay-tools/squawk#5109): its runner radios exist
 * only while it is open, and a pick closes it. These helpers open it first when it is closed, so a
 * test reads and clicks the radios as a user would.
 */
export function openRunnerPicker(): void {
  if (document.querySelector('[data-slot="agents-runner"]')) return
  const trigger = document.querySelector<HTMLButtonElement>('[data-slot="settings-agent-picker-trigger"]')
  if (trigger) fireEvent.click(trigger)
}

/** Every runner radio, opening the dropdown first. */
export function runnerRows(): Element[] {
  openRunnerPicker()
  return [...document.querySelectorAll('[data-slot="agents-runner"] [role="radio"]')]
}

/** The runner radio that matches `selector` inside the list, opening the dropdown first. */
export function runnerRow(selector: string): HTMLButtonElement | null {
  openRunnerPicker()
  return document.querySelector<HTMLButtonElement>(`[data-slot="agents-runner"] ${selector}`)
}

/** The runner radio named `name`, opening the dropdown first. */
export function runnerRadio(name: string): HTMLButtonElement {
  openRunnerPicker()
  return screen.getByRole('radio', { name }) as HTMLButtonElement
}

/** `runnerRadio` once the trigger has rendered. */
export async function findRunnerRadio(name: string): Promise<HTMLButtonElement> {
  return waitFor(() => runnerRadio(name))
}
