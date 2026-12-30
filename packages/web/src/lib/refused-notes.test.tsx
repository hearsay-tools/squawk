import { QueryClientProvider } from '@tanstack/react-query'
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, expect, it } from 'vitest'
import { createQueryClient } from '@/api/query-client'
import { hasUnsentInput } from '@/lib/version-reload'
import { placeOf, RefusedNotes, useRefuseNote } from './refused-notes'

type Note = Parameters<ReturnType<typeof useRefuseNote>>[0]
const reason = 'Fix the import: The task has a newer result.'
const note = (identity: Note['identity'], place: string, text: string): Note => ({ identity, place, reason, text })

function mount(notes: Note[]) {
  function Form() {
    const refuse = useRefuseNote()
    return <button type="button" onClick={() => notes.forEach(item => refuse(item, null))}>Refuse</button>
  }
  render(<QueryClientProvider client={createQueryClient()}><RefusedNotes /><Form /></QueryClientProvider>)
  fireEvent.click(screen.getByRole('button', { name: 'Refuse' }))
}
const shown = () => screen.queryAllByLabelText<HTMLTextAreaElement>('Unsent note').map(({ value }) => value)
const places = () => [...document.querySelectorAll('[data-slot="refused-note-place"]')].map(item => item.textContent)
const dismiss = (at: number) => fireEvent.click(within(document.querySelectorAll<HTMLElement>('[data-slot="refused-note"]')[at]!).getByRole('button', { name: 'Dismiss' }))

afterEach(cleanup)

it('keeps the text as it was typed', () => {
  mount([note(['', 'shop', 'a', 'id:1'], 'Shop', '  first\n    second\n')])
  expect(shown()).toEqual(['  first\n    second\n'])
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
