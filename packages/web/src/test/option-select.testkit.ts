import { fireEvent, screen } from '@testing-library/react'

/**
 * Choose `label` in the Radix select whose trigger is `trigger` (or is named `trigger`), the way a
 * keyboard user does: Enter opens the list, Enter on the option commits it.
 */
export async function chooseOption(trigger: HTMLElement | string, label: string | RegExp): Promise<void> {
  await openOptions(trigger)
  fireEvent.keyDown(await screen.findByRole('option', { name: label }), { key: 'Enter' })
}

/** Open the Radix select's option list from its trigger (or the trigger's accessible name). */
export async function openOptions(trigger: HTMLElement | string): Promise<void> {
  // jsdom has no layout: Radix scrolls the selected item into view and probes pointer capture.
  Element.prototype.scrollIntoView ??= () => {}
  Element.prototype.hasPointerCapture ??= () => false
  const element = typeof trigger === 'string' ? await screen.findByRole('combobox', { name: trigger }) : trigger
  fireEvent.keyDown(element, { key: 'Enter' })
}

/** The value a select trigger shows, as its caller's string (`''` for the inherit choice). */
export function selectedValue(trigger: HTMLElement | string): string | null {
  const element = typeof trigger === 'string' ? screen.getByRole('combobox', { name: trigger }) : trigger
  return element.getAttribute('data-value')
}

/** The values of every option the select offers, read by opening it and closing it again. */
export async function optionValues(trigger: HTMLElement | string): Promise<string[]> {
  const element = typeof trigger === 'string' ? await screen.findByRole('combobox', { name: trigger }) : trigger
  await openOptions(element)
  const options = await screen.findAllByRole('option')
  const values = options.map((option) => option.getAttribute('data-value') ?? '')
  fireEvent.keyDown(options[0]!, { key: 'Escape' })
  return values
}
