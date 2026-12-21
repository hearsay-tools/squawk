import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { useState } from 'react'
import { MemoryRouter } from 'react-router'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { ReferenceList } from './reference-overflow'

beforeAll(() => vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} }))
afterEach(cleanup)
const references = [812, 813, 814, 815, 816].map(number => ({ kind: 'PR' as const, number, url: `https://github.com/o/r/pull/${number}` }))
const list = (maxVisible = 2) => render(<MemoryRouter><ReferenceList references={references} maxVisible={maxVisible} taskTitle="Split work" projectId="other-project" runId="run" repoBase="https://github.com/o/r" plain /></MemoryRouter>)

describe('shared reference overflow', () => {
  it('restores the last inline reference when removing overflow frees enough space', async () => {
    let rowWidth = 100
    const observers: Array<() => void> = []
    vi.stubGlobal('ResizeObserver', class {
      constructor(callback: () => void) { observers.push(callback) }
      observe() {} unobserve() {} disconnect() {}
    })
    const rect = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      const slot = this.getAttribute('data-slot')
      const overflowWidth = document.querySelector('[data-slot="fit-overflow"] button') ? 50 : 0
      const left = slot === 'reference-list' ? 70 : 0
      const width = slot === 'fit-line' ? rowWidth - overflowWidth : slot === 'fit-overflow' ? overflowWidth : 50
      return { left, right: left + width, width, top: 0, bottom: 16, height: 16, x: left, y: 0, toJSON() {} }
    })
    function FittingRow() {
      const [overflow, setOverflow] = useState<HTMLSpanElement | null>(null)
      return <><span data-slot="fit-line"><ReferenceList references={references.slice(0, 1)} maxVisible={2}
        taskTitle="Split work" runId="run" plain fitContainer overflowContainer={overflow} /></span>
        <span data-slot="fit-overflow" ref={setOverflow} /></>
    }
    try {
      const { container } = render(<MemoryRouter><FittingRow /></MemoryRouter>)
      await waitFor(() => expect(screen.getByRole('button', { name: 'Show all 1 references for Split work' })).toBeTruthy())
      rowWidth = 150
      act(() => observers.forEach(callback => callback()))
      await waitFor(() => expect(container.querySelectorAll('[data-slot="pr-chip"]')).toHaveLength(1))
      expect(container.querySelector('[data-slot="reference-overflow"]')).toBeNull()
    } finally {
      rect.mockRestore()
      vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
    }
  })
  it('keeps a single inline reference when it exactly fits without reserving a phantom trailing gap', async () => {
    const rect = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      const slot = this.getAttribute('data-slot')
      const left = slot === 'reference-list' ? 70 : 0
      const width = slot === 'fit-line' ? 120 : 50
      return { left, right: left + width, width, top: 0, bottom: 16, height: 16, x: left, y: 0, toJSON() {} }
    })
    try {
      const { container } = render(<MemoryRouter><span data-slot="fit-line">
        <ReferenceList references={references.slice(0, 1)} maxVisible={2} taskTitle="Split work" runId="run" plain fitContainer />
      </span></MemoryRouter>)
      await waitFor(() => expect(container.querySelectorAll('[data-slot="pr-chip"]')).toHaveLength(1))
      expect(container.querySelector('[data-slot="reference-overflow"]')).toBeNull()
    } finally { rect.mockRestore() }
  })
  it('gives inline references priority over the droppable age', async () => {
    const rect = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      const slot = this.getAttribute('data-slot')
      const left = slot === 'reference-list' ? 70 : 0
      const width = slot === 'fit-line' ? 130 : slot === 'task-row-age' ? 30 : slot === 'separator' ? 10 : 50
      return { left, right: left + width, width, top: 0, bottom: 16, height: 16, x: left, y: 0, toJSON() {} }
    })
    try {
      const { container } = render(<MemoryRouter><span data-slot="fit-line">
        <ReferenceList references={references.slice(0, 1)} maxVisible={2} taskTitle="Split work" runId="run" plain fitContainer />
        <span data-slot="separator" aria-hidden="true"> · </span><span data-slot="task-row-age">30m</span>
      </span></MemoryRouter>)
      await waitFor(() => expect(container.querySelectorAll('[data-slot="pr-chip"]')).toHaveLength(1))
      expect(container.querySelector('[data-slot="reference-overflow"]')).toBeNull()
    } finally { rect.mockRestore() }
  })
  it('shows two compact references and names every hidden reference', () => {
    const { container } = list()
    expect(container.querySelectorAll('[data-slot="pr-chip"]')).toHaveLength(2)
    expect(container.querySelector('[data-slot="pr-chip"]')?.textContent).toBe('#812')
    const trigger = screen.getByRole('button', { name: 'Show all 5 references for Split work' })
    expect(trigger.textContent).toBe('+3')
    expect(trigger.getAttribute('title')).toBe('PR #814, PR #815, PR #816')
  })
  it('opens all links with mouse keyboard and touch', async () => {
    list(1)
    const trigger = screen.getByRole('button', { name: 'Show all 5 references for Split work' })
    expect(trigger.textContent).toBe('+4')
    fireEvent.pointerEnter(trigger, { pointerType: 'touch' })
    fireEvent.click(trigger)
    await waitFor(() => expect(document.querySelector('[data-slot="reference-overflow-list"]')).not.toBeNull())
    const panel = document.querySelector('[data-slot="reference-overflow-list"]')!
    expect([...panel.querySelectorAll('a')].map(link => link.getAttribute('href'))).toEqual(references.map(ref => `/p/other-project/tasks/run/pr/${ref.number}`))
    fireEvent.keyDown(trigger, { key: 'Escape' })
  })
  // A mouse always hovers before it clicks. Once the hover-open has rendered, Radix's click toggle
  // would close the list the reader just pressed; e2e only saw it under load, when the commit won.
  it('keeps a hover-opened list open when the mouse then clicks it, and hands focus to the list', async () => {
    list(1)
    const trigger = screen.getByRole('button', { name: 'Show all 5 references for Split work' })
    fireEvent.pointerEnter(trigger, { pointerType: 'mouse' })
    expect(document.querySelector('[data-slot="reference-overflow-list"]')).not.toBeNull()
    fireEvent.pointerDown(trigger, { pointerType: 'mouse' })
    fireEvent.click(trigger)
    const panel = document.querySelector('[data-slot="reference-overflow-list"]')
    expect(panel).not.toBeNull()
    await waitFor(() => expect(panel!.contains(document.activeElement)).toBe(true))
    // A second click is an ordinary toggle again.
    fireEvent.pointerDown(trigger, { pointerType: 'mouse' })
    fireEvent.click(trigger)
    await waitFor(() => expect(document.querySelector('[data-slot="reference-overflow-list"]')).toBeNull())
  })
  it('keeps scope and focus when overflow is portaled', async () => {
    list()
    const trigger = screen.getByRole('button', { name: 'Show all 5 references for Split work' })
    trigger.focus()
    fireEvent.click(trigger)
    await waitFor(() => expect(document.querySelector('[data-slot="reference-overflow-list"]')).not.toBeNull())
    fireEvent.pointerEnter(document.querySelector('[data-slot="reference-overflow-list"]')!, { pointerType: 'mouse' })
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' })
    await waitFor(() => expect(document.activeElement).toBe(trigger))
  })
  it('does not oscillate when a portaled overflow pill shrinks from +10 to +11', async () => {
    const twelve = Array.from({ length: 12 }, (_, index) => ({
      kind: 'PR' as const,
      number: 5597 - index,
      url: `https://github.com/o/r/pull/${5597 - index}`,
    }))
    // Mimic proportional font widths: `+10` (28.5px) is wider than `+11` (25px), while 2 chips
    // need 56 + 57 + 4 = 117px. At rowWidth 215 (left 70 -> 145px total):
    //   with +10: 145 - 28.5 = 116.5 < 117 (2 chips do NOT fit)
    //   with +11: 145 - 25.0 = 120.0 >= 117 (without per-count width cache, 2 chips look like they fit!)
    let rowWidth = 215
    const observers: Array<() => void> = []
    vi.stubGlobal('ResizeObserver', class {
      constructor(callback: () => void) { observers.push(callback) }
      observe() {} unobserve() {} disconnect() {}
    })
    const rect = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      const slot = this.getAttribute('data-slot')
      const button = document.querySelector<HTMLElement>('[data-slot="fit-overflow"] [data-slot="reference-overflow"]')
      const overflowWidth = button ? (button.textContent === '+10' ? 28.5 : 25) : 0
      const left = slot === 'reference-list' ? 70 : 0
      const width = slot === 'fit-line'
        ? rowWidth - overflowWidth
        : slot === 'fit-overflow' || slot === 'reference-overflow'
          ? overflowWidth
          : slot === 'pr-chip'
            ? (this.textContent === '#5597' ? 56 : 57)
            : 50
      return { left, right: left + width, width, top: 0, bottom: 16, height: 16, x: left, y: 0, toJSON() {} }
    })
    function FittingRow() {
      const [overflow, setOverflow] = useState<HTMLSpanElement | null>(null)
      return <><span data-slot="fit-line"><ReferenceList references={twelve} maxVisible={2}
        taskTitle="Deepening modules" runId="run" plain fitContainer overflowContainer={overflow} /></span>
        <span data-slot="fit-overflow" ref={setOverflow} /></>
    }
    try {
      const { container } = render(<MemoryRouter><FittingRow /></MemoryRouter>)
      await waitFor(() => expect(screen.getByRole('button', { name: 'Show all 12 references for Deepening modules' }).textContent).toBe('+11'))
      expect(container.querySelectorAll('[data-slot="pr-chip"]')).toHaveLength(1)
      // Re-measuring at the same rowWidth must stay at 1 chip (+11), never bounce back to 2 chips (+10).
      for (let cycle = 0; cycle < 4; cycle += 1) {
        act(() => observers.forEach((callback) => callback()))
        expect(container.querySelectorAll('[data-slot="pr-chip"]')).toHaveLength(1)
        expect(screen.getByRole('button', { name: 'Show all 12 references for Deepening modules' }).textContent).toBe('+11')
      }
      // Growing the row enough to fit both chips AND `+10` plus 1px slack expands cleanly to 2 chips.
      rowWidth = 217
      act(() => observers.forEach((callback) => callback()))
      await waitFor(() => expect(container.querySelectorAll('[data-slot="pr-chip"]')).toHaveLength(2))
      expect(screen.getByRole('button', { name: 'Show all 12 references for Deepening modules' }).textContent).toBe('+10')
    } finally {
      rect.mockRestore()
      vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
    }
  })
  it('does not oscillate when an inline overflow pill shrinks from +10 to +11', async () => {
    const twelve = Array.from({ length: 12 }, (_, index) => ({
      kind: 'PR' as const,
      number: 5597 - index,
      url: `https://github.com/o/r/pull/${5597 - index}`,
    }))
    // Inline overflow: 2 chips + 2 gaps + +10 = 56 + 57 + 8 + 28.5 = 149.5; with +11 = 146.
    // Available = 218 - 70 = 148: too tight for +10, wide enough for +11.
    const observers: Array<() => void> = []
    vi.stubGlobal('ResizeObserver', class {
      constructor(callback: () => void) { observers.push(callback) }
      observe() {} unobserve() {} disconnect() {}
    })
    const rect = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      const slot = this.getAttribute('data-slot')
      const left = slot === 'reference-list' ? 70 : 0
      const width = slot === 'fit-line'
        ? 218
        : slot === 'reference-overflow'
          ? (this.textContent === '+10' ? 28.5 : 25)
          : slot === 'pr-chip'
            ? (this.textContent === '#5597' ? 56 : 57)
            : 50
      return { left, right: left + width, width, top: 0, bottom: 16, height: 16, x: left, y: 0, toJSON() {} }
    })
    try {
      const { container } = render(<MemoryRouter><span data-slot="fit-line">
        <ReferenceList references={twelve} maxVisible={2} taskTitle="Deepening modules" runId="run" plain fitContainer />
      </span></MemoryRouter>)
      await waitFor(() => expect(screen.getByRole('button', { name: 'Show all 12 references for Deepening modules' }).textContent).toBe('+11'))
      expect(container.querySelectorAll('[data-slot="pr-chip"]')).toHaveLength(1)
      for (let cycle = 0; cycle < 4; cycle += 1) {
        act(() => observers.forEach((callback) => callback()))
        expect(container.querySelectorAll('[data-slot="pr-chip"]')).toHaveLength(1)
        expect(screen.getByRole('button', { name: 'Show all 12 references for Deepening modules' }).textContent).toBe('+11')
      }
    } finally {
      rect.mockRestore()
      vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
    }
  })
})
