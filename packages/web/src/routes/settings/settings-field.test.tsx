import { cleanup, render } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'

import { SETTINGS_GRID_CLASS, SettingsField } from './settings-field'

/**
 * The Settings row chassis (hearsay-tools/squawk#4380, hearsay-tools/squawk#4936): every labelled row
 * shares one title column, so control columns line up across sibling Settings pages.
 */
afterEach(cleanup)

const field = () => document.querySelector<HTMLElement>('section.settings-field')!

describe('SettingsField', () => {
  it('lays a labelled row on the shared two-column grid', () => {
    render(<SettingsField title="Max parallel tasks" hint="Limits how many tasks run at once."><input aria-label="n" /></SettingsField>)
    expect(field().dataset.layout).toBe('grid')
    for (const token of SETTINGS_GRID_CLASS.split(' ')) expect(field().classList).toContain(token)
    // The heading block is the grid's first cell: no extra wrapper without an action.
    expect(field().firstElementChild?.querySelector('h2')?.textContent).toBe('Max parallel tasks')
    expect(field().querySelector('[data-slot="settings-field-head"]')).toBeNull()
  })

  it('keeps a wide field off the grid', () => {
    render(<SettingsField wide title="Registered projects" hint="Connected repositories."><ul /></SettingsField>)
    expect(field().dataset.layout).toBe('wide')
    expect(field().classList).not.toContain('md:grid')
  })

  it('puts an action at the end of the title row', () => {
    render(
      <SettingsField wide title="Registered projects" hint="Connected repositories." action={<button type="button">Add project</button>}>
        <ul />
      </SettingsField>,
    )
    const head = field().querySelector<HTMLElement>('[data-slot="settings-field-head"]')!
    expect(head.firstElementChild?.querySelector('h2')?.textContent).toBe('Registered projects')
    expect(head.lastElementChild?.textContent).toBe('Add project')
    expect(head.nextElementSibling?.classList).toContain('settings-field-control')
  })
})
