import { cleanup, fireEvent, render } from '@testing-library/react'
import { useState } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { SettingsListDetail } from './settings-list-detail'

let desktop = false
// jsdom has no layout box, so the split check falls back to the desktop media query.
vi.mock('@/lib/use-desktop', () => ({ useIsDesktop: () => desktop }))

afterEach(() => cleanup())

const ITEMS = [
  { id: 'a', name: 'Alpha' },
  { id: 'b', name: 'Beta' },
]

function List({ items = ITEMS }: { items?: typeof ITEMS }) {
  const [selected, setSelected] = useState<string | null>(null)
  return (
    <SettingsListDetail
      slot="demo"
      label="Demo items"
      items={items}
      itemKey={(item) => item.id}
      selectedKey={selected}
      onSelect={setSelected}
      row={(item) => item.name}
      detail={(item) => (
        <>
          <p data-testid="detail">{item.name} detail</p>
          <input aria-label="note" defaultValue="" />
        </>
      )}
      empty={<p data-testid="empty">Nothing here</p>}
    />
  )
}

const rows = () => [...document.querySelectorAll<HTMLButtonElement>('[data-slot="demo-row"]')]
const details = () => [...document.querySelectorAll('[data-testid="detail"]')].map((node) => node.textContent)

describe('SettingsListDetail', () => {
  it('on a narrow page expands the picked row in place and folds it on a second click', () => {
    desktop = false
    render(<List />)
    expect(document.querySelector('[data-slot="demo"]')?.getAttribute('data-layout')).toBe('stack')
    expect(details()).toEqual([])
    fireEvent.click(rows()[1]!)
    expect(details()).toEqual(['Beta detail'])
    expect(rows()[1]!.getAttribute('aria-expanded')).toBe('true')
    expect(rows()[1]!.closest('li')?.querySelector('[data-slot="demo-detail"]')).not.toBeNull()
    fireEvent.click(rows()[1]!)
    expect(details()).toEqual([])
  })

  it('on a wide page shows the first item in a side pane until another row is picked', () => {
    desktop = true
    render(<List />)
    expect(document.querySelector('[data-slot="demo"]')?.getAttribute('data-layout')).toBe('split')
    expect(details()).toEqual(['Alpha detail'])
    expect(rows()[0]!.getAttribute('aria-pressed')).toBe('true')
    fireEvent.click(rows()[1]!)
    fireEvent.click(rows()[1]!)
    expect(details()).toEqual(['Beta detail'])
    expect(rows()[1]!.hasAttribute('aria-expanded')).toBe(false)
  })

  it('starts a fresh detail for each picked item, so typed input never carries over', () => {
    desktop = true
    render(<List />)
    const note = () => document.querySelector<HTMLInputElement>('input[aria-label="note"]')!
    fireEvent.change(note(), { target: { value: 'half-typed for Alpha' } })
    fireEvent.click(rows()[1]!)
    expect(details()).toEqual(['Beta detail'])
    expect(note().value).toBe('')
  })

  it('shows the empty state when there are no items', () => {
    desktop = true
    render(<List items={[]} />)
    expect(document.querySelector('[data-testid="empty"]')).not.toBeNull()
    expect(rows()).toEqual([])
  })
})
