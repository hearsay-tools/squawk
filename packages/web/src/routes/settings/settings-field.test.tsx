import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

import { cleanup, render } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'

import {
  SETTINGS_GRID_CLASS,
  SETTINGS_TOGGLE_BODY_CLASS,
  SETTINGS_TOGGLE_CELL_CLASS,
  SETTINGS_TOGGLE_GRID_CLASS,
  SETTINGS_TOGGLE_HEAD_CLASS,
  SettingsField,
} from './settings-field'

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

  // hearsay-tools/squawk#5008: a switch sits at the row's right edge on every Settings page.
  it('puts a toggle in the end column and keeps what it governs in the control column', () => {
    render(
      <SettingsField title="Monitoring wake-up" hint="Wake monitoring sessions periodically." toggle={<button type="button" role="switch" aria-checked="true" />}>
        <input aria-label="Wake interval" />
      </SettingsField>,
    )
    for (const token of SETTINGS_TOGGLE_GRID_CLASS.split(' ')) expect(field().classList).toContain(token)
    // The title column is the same 18rem as every other row, so the control column starts at one x.
    expect(SETTINGS_TOGGLE_GRID_CLASS).toContain('md:grid-cols-[minmax(0,18rem)_minmax(0,1fr)_auto]')
    expect(SETTINGS_GRID_CLASS).toContain('md:grid-cols-[minmax(0,18rem)_minmax(0,1fr)]')
    const [head, toggle, control] = [...field().children] as HTMLElement[]
    for (const token of SETTINGS_TOGGLE_HEAD_CLASS.split(' ')) expect(head!.classList).toContain(token)
    expect(toggle!.dataset.slot).toBe('settings-field-toggle')
    for (const token of SETTINGS_TOGGLE_CELL_CLASS.split(' ')) expect(toggle!.classList).toContain(token)
    expect(toggle!.querySelector('[role="switch"]')).not.toBeNull()
    for (const token of SETTINGS_TOGGLE_BODY_CLASS.split(' ')) expect(control!.classList).toContain(token)
    expect(control!.querySelector('input')).not.toBeNull()
  })

  it('renders no empty control cell beside a toggle that governs nothing', () => {
    render(<SettingsField title="Auto-resume" hint="Resumes tasks." toggle={<button type="button" role="switch" aria-checked="false" />}>{null}</SettingsField>)
    expect(field().querySelector('.settings-field-control')).toBeNull()
    expect(field().querySelector('[data-slot="settings-field-toggle"] [role="switch"]')).not.toBeNull()
  })
})

// hearsay-tools/squawk#5008: the Settings stylesheet is unlayered, so a textarea min-height there would
// override the multi-line height each textarea sets and squeeze it to one line.
describe('Settings textareas', () => {
  it('leaves textarea heights to their components', () => {
    const css = readFileSync(resolve(import.meta.dirname, 'settings-interiors.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '')
    for (const rule of css.matchAll(/([^{}]+)\{([^}]*)\}/g)) {
      if (/min-height/.test(rule[2]!)) expect(rule[1]).not.toMatch(/textarea|agents-system-prompt/)
    }
  })
})
