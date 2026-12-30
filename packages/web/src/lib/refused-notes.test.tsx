import { QueryClientProvider } from '@tanstack/react-query'
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, expect, it } from 'vitest'
import { createQueryClient } from '@/api/query-client'
import { hasUnsentInput } from '@/lib/version-reload'
import { useDecisionDraft } from './decision-drafts'
import { placeOf, RefusedNotes, useRefusal } from './refused-notes'

type Identity = Parameters<typeof useRefusal>[0]['identity']
type Note = { identity: Identity; place: string; text: string }
const reason = 'Fix the import: The task has a newer result.'
const note = (identity: Identity, place: string, text: string): Note => ({ identity, place, text })

function Form({ identity, place, text, at }: Note & { at: number }) {
  const store = useDecisionDraft('project', `run-${at}`, 'failed', 'version')
  const refusal = useRefusal({ identity, place, store })
  return <>
    <input aria-label="Note" value={store.draft.text} onChange={event => store.update(draft => ({ ...draft, text: event.target.value }))} />
    <button type="button" onClick={() => { store.update(draft => ({ ...draft, text })); refusal.refused(reason) }}>Refuse</button>
  </>
}

/** Refuses each note in its own form. The forms then go away, as after a read. */
function mount(notes: Note[], change?: string) {
  const client = createQueryClient()
  const page = (forms: boolean) => <QueryClientProvider client={client}>
    <RefusedNotes />{forms ? notes.map((item, at) => <Form key={at} at={at} {...item} />) : null}
  </QueryClientProvider>
  const view = render(page(true))
  screen.getAllByRole('button', { name: 'Refuse' }).forEach(button => fireEvent.click(button))
  expect(shown()).toEqual([])
  if (change !== undefined) fireEvent.change(screen.getByLabelText('Note'), { target: { value: change } })
  view.rerender(page(false))
  return { back: () => view.rerender(page(true)) }
}
const shown = () => screen.queryAllByLabelText<HTMLTextAreaElement>('Unsent note').map(({ value }) => value)
const places = () => [...document.querySelectorAll('[data-slot="refused-note-place"]')].map(item => item.textContent)
const dismiss = (at: number) => fireEvent.click(within(document.querySelectorAll<HTMLElement>('[data-slot="refused-note"]')[at]!).getByRole('button', { name: 'Dismiss' }))

afterEach(() => {
  while (document.querySelector('[data-slot="refused-note"]')) dismiss(0)
  cleanup()
})

it('has the text as it was last in the form, also when the user changed it after the refusal', () => {
  mount([note(['', 'shop', 'a', 'id:1'], 'Shop', 'Sent')], 'Sent, and changed ')
  expect(shown()).toEqual(['Sent, and changed '])
  expect(document.activeElement).toBe(document.querySelector('[data-slot="refused-note"]'))
})

it('keeps the text as it was typed', () => {
  mount([note(['', 'shop', 'a', 'id:1'], 'Shop', '  first,   second  ')])
  expect(shown()).toEqual(['  first,   second  '])
})

it('keeps the same text apart for each host, project, task and result, and says where each is', () => {
  mount([
    note(['', 'shop', 'a', 'id:1'], 'Shop · 0001', 'Same'),
    note(['', 'billing', 'a', 'id:1'], 'Billing · 0001', 'Same'),
    note(['build', 'shop', 'a', 'id:1'], placeOf(['Build server', 'Shop', '0001']), 'Same'),
    note(['', 'shop', 'a', 'id:2'], 'Shop · 0001', 'Same'),
    note(['', 'shop', 'b', 'id:1'], 'Shop · 0002', 'Same'),
  ])
  expect(shown()).toHaveLength(5)
  expect(places()).toEqual(['Shop · 0001', 'Billing · 0001', 'Build server · Shop · 0001', 'Shop · 0001', 'Shop · 0002'])
})

it('moves the text: after Dismiss the form is empty again, also when no read closed its draft', () => {
  const page = mount([note(['', 'shop', 'a', 'id:1'], 'Shop', 'Sent')])
  page.back()
  expect(screen.getByLabelText('Note')).toHaveProperty('value', '')
  expect(shown()).toEqual(['Sent'])
  dismiss(0)
  expect(hasUnsentInput()).toBe(false)
  expect(screen.queryByDisplayValue('Sent')).toBeNull()
})

it('says a repeated refusal of one text once, and keeps a changed text beside the first', () => {
  const same = ['', 'shop', 'a', 'id:1']
  mount([note(same, 'Shop', 'One'), note(same, 'Shop', 'One'), note(same, 'Shop', 'One more')])
  expect(shown()).toEqual(['One', 'One more'])
})

it('holds a page reload until the last text is dismissed, and not for a refusal without text', () => {
  mount([note(['', 'shop', 'a', 'id:1'], 'Shop', 'One'), note(['', 'shop', 'b', 'id:1'], 'Shop', 'Two'), note(['', 'shop', 'c', 'id:1'], 'Shop', '')])
  dismiss(0)
  expect(shown()).toEqual(['Two'])
  expect(hasUnsentInput()).toBe(true)
  dismiss(0)
  expect(screen.getByText(reason)).toBeTruthy()
  expect(hasUnsentInput()).toBe(false)
})
