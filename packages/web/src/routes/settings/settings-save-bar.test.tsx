import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { useState } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { setApiScope } from '@open-mercato/cezar-api-client/utils/project-scope'
import { hasUnsentInput } from '@/lib/version-reload'
import { SAVED_CUE_MS } from './save-cue'
import { ComponentDraftGate, SettingsDraftScope, useSettingsDraft } from './settings-save-bar'

afterEach(() => {
  cleanup()
  vi.useRealTimers()
})

/** A typed field the way a section writes one: a saved value, a draft, and a save that can fail. */
function Field({
  name,
  initial = '',
  write,
  invalidWhen,
}: {
  name: string
  initial?: string
  write?: (value: string) => Promise<void>
  invalidWhen?: (value: string) => boolean
}) {
  const [saved, setSaved] = useState(initial)
  const [draft, setDraft] = useState(initial)
  useSettingsDraft({
    dirty: draft !== saved,
    invalid: invalidWhen?.(draft) ?? false,
    save: async () => {
      await (write ?? (async () => {}))(draft)
      setSaved(draft)
    },
    discard: () => setDraft(saved),
  })
  return (
    <label>
      {name}
      <input aria-label={name} value={draft} onChange={(event) => setDraft(event.target.value)} />
      <span data-testid={`${name}-saved`}>{saved}</span>
    </label>
  )
}

const bar = () => document.querySelector('[data-slot="settings-save-bar"]')
const saveButton = () => document.querySelector<HTMLButtonElement>('[data-action="settings-save"]')!
const discardButton = () => document.querySelector<HTMLButtonElement>('[data-action="settings-discard"]')!

const saveStatus = () => document.querySelector<HTMLElement>('[data-slot="settings-save-status"]')

describe('Settings save bar', () => {
  it('rules the status off from the first field in its own row, which the panel reset leaves alone', () => {
    render(<section className="settings-panel"><SettingsDraftScope><Field name="a" initial="x" /></SettingsDraftScope></section>)
    const row = saveStatus()!.parentElement!
    // The panel zeroes padding and margin on direct `[data-slot]` children; the row has none.
    expect(row.parentElement?.className).toBe('settings-panel')
    expect(row.hasAttribute('data-slot')).toBe(false)
    for (const token of ['border-b', 'pbe-2.5', '[.settings-panel_&]:mbe-6']) expect(row.classList).toContain(token)
  })

  it('says above the fold that a pristine page with typed fields is saved, and when it is not', () => {
    render(<SettingsDraftScope><Field name="a" initial="x" /></SettingsDraftScope>)
    expect(saveStatus()?.textContent).toBe('All changes saved')
    expect(saveStatus()?.parentElement?.nextElementSibling?.textContent).toContain('a')
    fireEvent.change(screen.getByLabelText('a'), { target: { value: 'y' } })
    expect(saveStatus()?.dataset.state).toBe('dirty')
    expect(saveStatus()?.textContent).toBe('Unsaved changes')
  })

  it('shows no persistence cue on a page without typed fields', () => {
    render(<SettingsDraftScope><p>instant toggles only</p></SettingsDraftScope>)
    expect(saveStatus()).toBeNull()
  })

  it('stays hidden until a field holds an edit, and hides again when the edit is undone', () => {
    render(<SettingsDraftScope><Field name="a" initial="x" /></SettingsDraftScope>)
    expect(bar()).toBeNull()
    fireEvent.change(screen.getByLabelText('a'), { target: { value: 'y' } })
    expect(bar()?.textContent).toContain('Unsaved changes')
    expect(hasUnsentInput()).toBe(true)
    fireEvent.change(screen.getByLabelText('a'), { target: { value: 'x' } })
    expect(bar()).toBeNull()
  })

  it('saves every dirty field with one click, then says Saved and hides', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    const writes: string[] = []
    const write = async (value: string) => {
      writes.push(value)
    }
    render(
      <SettingsDraftScope>
        <Field name="a" write={write} />
        <Field name="b" write={write} />
        <Field name="c" write={write} />
      </SettingsDraftScope>,
    )
    fireEvent.change(screen.getByLabelText('a'), { target: { value: '1' } })
    fireEvent.change(screen.getByLabelText('b'), { target: { value: '2' } })
    expect(document.querySelectorAll('[data-action="settings-save"]')).toHaveLength(1)
    fireEvent.click(saveButton())
    await waitFor(() => expect(bar()?.getAttribute('data-state')).toBe('saved'))
    expect(writes.sort()).toEqual(['1', '2'])
    expect(screen.getByTestId('a-saved').textContent).toBe('1')
    expect(bar()?.textContent).toBe('Saved')
    act(() => vi.advanceTimersByTime(SAVED_CUE_MS))
    expect(bar()).toBeNull()
  })

  it('discards every dirty field', () => {
    render(
      <SettingsDraftScope>
        <Field name="a" initial="keep" />
        <Field name="b" initial="also" />
      </SettingsDraftScope>,
    )
    fireEvent.change(screen.getByLabelText('a'), { target: { value: 'gone' } })
    fireEvent.change(screen.getByLabelText('b'), { target: { value: 'gone too' } })
    fireEvent.click(discardButton())
    expect((screen.getByLabelText('a') as HTMLInputElement).value).toBe('keep')
    expect((screen.getByLabelText('b') as HTMLInputElement).value).toBe('also')
    expect(bar()).toBeNull()
  })

  it('turns Save off and names how many fields to fix while a draft is invalid', () => {
    render(
      <SettingsDraftScope>
        <Field name="n" invalidWhen={(value) => !/^\d*$/.test(value)} />
      </SettingsDraftScope>,
    )
    fireEvent.change(screen.getByLabelText('n'), { target: { value: 'abc' } })
    expect(saveButton().disabled).toBe(true)
    expect(bar()?.textContent).toContain('fix 1 field')
    expect(discardButton().disabled).toBe(false)
  })

  it('keeps only the failed field dirty after a partial failure', async () => {
    render(
      <SettingsDraftScope>
        <Field name="ok" />
        <Field name="bad" write={async () => { throw new Error('nope') }} />
      </SettingsDraftScope>,
    )
    fireEvent.change(screen.getByLabelText('ok'), { target: { value: '1' } })
    fireEvent.change(screen.getByLabelText('bad'), { target: { value: '2' } })
    fireEvent.click(saveButton())
    await waitFor(() => expect(bar()?.textContent).toContain('1 field did not save'))
    expect(screen.getByTestId('ok-saved').textContent).toBe('1')
    expect(screen.getByTestId('bad-saved').textContent).toBe('')
    expect((screen.getByLabelText('bad') as HTMLInputElement).value).toBe('2')
  })

  it('forgets a field that unmounts with an edit', () => {
    function Toggle() {
      const [shown, setShown] = useState(true)
      return (
        <>
          <button type="button" onClick={() => setShown(false)}>hide</button>
          {shown ? <Field name="a" /> : null}
        </>
      )
    }
    render(<SettingsDraftScope><Toggle /></SettingsDraftScope>)
    fireEvent.change(screen.getByLabelText('a'), { target: { value: 'x' } })
    expect(bar()).not.toBeNull()
    fireEvent.click(screen.getByText('hide'))
    expect(bar()).toBeNull()
  })

  it.each(['revoked', 'removed'])('does not start a queued write when the field is %s', async state => {
    let release!: () => void
    const first = vi.fn(() => new Promise<void>(resolve => { release = resolve }))
    const later = vi.fn(async () => {})
    const page = (access: string) => <SettingsDraftScope>
      <Field name="a" write={first} />
      {access !== 'removed' && <ComponentDraftGate.Provider value={{ allowed: access === 'allowed', rejected: vi.fn() }}>
        <Field name="b" write={later} />
      </ComponentDraftGate.Provider>}
    </SettingsDraftScope>
    const { rerender } = render(page('allowed'))
    fireEvent.change(screen.getByLabelText('a'), { target: { value: '1' } })
    fireEvent.change(screen.getByLabelText('b'), { target: { value: '2' } })
    fireEvent.click(saveButton())
    expect(first).toHaveBeenCalledOnce()
    rerender(page(state))
    await act(async () => release())
    expect(later).not.toHaveBeenCalled()
    if (state === 'revoked') {
      expect(saveButton().disabled).toBe(true)
      fireEvent.click(discardButton())
      expect(hasUnsentInput()).toBe(false)
    }
  })

  it('stops a save batch when its scope goes away, so later writes never leave under another scope', async () => {
    let release!: () => void
    const writes: string[] = []
    const held = async (value: string) => {
      writes.push(value)
      await new Promise<void>((resolve) => { release = resolve })
    }
    const later = async (value: string) => {
      writes.push(value)
    }
    const page = (scope: string) => (
      <SettingsDraftScope key={scope}>
        <Field name="a" write={held} />
        <Field name="b" write={later} />
      </SettingsDraftScope>
    )
    const { rerender } = render(page('project-a'))
    fireEvent.change(screen.getByLabelText('a'), { target: { value: '1' } })
    fireEvent.change(screen.getByLabelText('b'), { target: { value: '2' } })
    fireEvent.click(saveButton())
    await waitFor(() => expect(writes).toEqual(['1']))
    // The shell keys the scope by project: switching project mounts a fresh one.
    rerender(page('project-b'))
    await act(async () => release())
    expect(writes).toEqual(['1'])
    expect(bar()).toBeNull()
  })

  it('stops a save batch the moment the API scope moves, before the old page unmounts', async () => {
    setApiScope('project-a')
    let release!: () => void
    const writes: string[] = []
    const held = async (value: string) => {
      writes.push(value)
      await new Promise<void>((resolve) => { release = resolve })
    }
    const later = async (value: string) => {
      writes.push(value)
    }
    render(
      <SettingsDraftScope>
        <Field name="a" write={held} />
        <Field name="b" write={later} />
      </SettingsDraftScope>,
    )
    fireEvent.change(screen.getByLabelText('a'), { target: { value: '1' } })
    fireEvent.change(screen.getByLabelText('b'), { target: { value: '2' } })
    fireEvent.click(saveButton())
    await waitFor(() => expect(writes).toEqual(['1']))
    // A project switch rebinds the module scope during render, while this page is still mounted.
    setApiScope('project-b')
    await act(async () => release())
    expect(writes).toEqual(['1'])
    setApiScope(null)
  })

  it('locks Save and Discard while a field writes on its own, outside the bar', () => {
    function Busy({ busy }: { busy: boolean }) {
      useSettingsDraft({ dirty: true, busy, save: async () => {}, discard: () => {} })
      return null
    }
    const { rerender } = render(<SettingsDraftScope><Busy busy /></SettingsDraftScope>)
    expect(bar()?.getAttribute('data-state')).toBe('saving')
    expect(saveButton().disabled).toBe(true)
    expect(discardButton().disabled).toBe(true)
    rerender(<SettingsDraftScope><Busy busy={false} /></SettingsDraftScope>)
    expect(saveButton().disabled).toBe(false)
    expect(discardButton().disabled).toBe(false)
  })

  it('shows no bar while a clean field writes on its own', () => {
    function Clean() {
      useSettingsDraft({ dirty: false, busy: true, save: async () => {}, discard: () => {} })
      return null
    }
    render(<SettingsDraftScope><Clean /></SettingsDraftScope>)
    expect(bar()).toBeNull()
  })

  it('refuses a field rendered outside a scope', () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    expect(() => render(<Field name="a" />)).toThrow(/SettingsDraftScope/)
  })
})
