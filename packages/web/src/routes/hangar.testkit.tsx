import { fireEvent, screen } from '@testing-library/react'

export const readRow = (id: string) => document.querySelector<HTMLElement>(`[data-slot="hangar-read-row"][data-run-id="${id}"]`)
export const viewLink = (to: 'active' | 'archived') => document.querySelector<HTMLElement>(`[data-slot="hangar-view-link"][data-view="${to}"]`)!
export const archiveTotal = () => document.querySelector('[data-slot="archive-total"][aria-current="page"]')

export async function chooseAction(title: string, name: string) {
  fireEvent.keyDown(await screen.findByRole('button', { name: `Actions for ${title}` }), { key: 'Enter' })
  fireEvent.click(await screen.findByRole('menuitem', { name }))
}
