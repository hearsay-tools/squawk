import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'

import {
  DEFAULT_WORKBENCH_TREE_WIDTH,
  MIN_WORKBENCH_TREE_WIDTH,
  WORKBENCH_TREE_STEP,
  WORKBENCH_TREE_STORAGE_KEY,
} from '@/lib/workbench-split'

import { CodeWorkbench } from './code-workbench'
import { MiddleTruncatedName, nameTail } from './middle-truncated-name'

afterEach(() => {
  cleanup()
  localStorage.clear()
})

const renderWorkbench = () =>
  render(
    <CodeWorkbench treeSlot="changes-tree-pane" tree={<p>tree</p>}>
      <main data-slot="detail">detail</main>
    </CodeWorkbench>,
  )

const treeWidth = () =>
  (document.querySelector('[data-slot="code-workbench"]') as HTMLElement).style.getPropertyValue('--workbench-tree')

describe('CodeWorkbench', () => {
  it('lays out the tree pane, the divider and the detail in that order', () => {
    renderWorkbench()
    const slots = [...document.querySelector('[data-slot="code-workbench"]')!.children].map((el) => el.getAttribute('data-slot'))
    expect(slots).toEqual(['changes-tree-pane', 'workbench-divider', 'detail'])
    expect(treeWidth()).toBe(`${DEFAULT_WORKBENCH_TREE_WIDTH}px`)
  })

  it('starts from the stored width that another workbench saved', () => {
    localStorage.setItem(WORKBENCH_TREE_STORAGE_KEY, '360')
    renderWorkbench()
    expect(treeWidth()).toBe('360px')
    expect(screen.getByRole('separator', { name: 'Resize the file tree' }).getAttribute('aria-valuenow')).toBe('360')
  })

  it('moves by a step on the arrow keys, goes to the minimum on Home and resets on Enter, storing each width', () => {
    renderWorkbench()
    const divider = screen.getByRole('separator', { name: 'Resize the file tree' })

    fireEvent.keyDown(divider, { key: 'ArrowRight' })
    expect(treeWidth()).toBe(`${DEFAULT_WORKBENCH_TREE_WIDTH + WORKBENCH_TREE_STEP}px`)
    expect(localStorage.getItem(WORKBENCH_TREE_STORAGE_KEY)).toBe(String(DEFAULT_WORKBENCH_TREE_WIDTH + WORKBENCH_TREE_STEP))

    fireEvent.keyDown(divider, { key: 'ArrowLeft' })
    fireEvent.keyDown(divider, { key: 'ArrowLeft' })
    expect(treeWidth()).toBe(`${DEFAULT_WORKBENCH_TREE_WIDTH - WORKBENCH_TREE_STEP}px`)

    fireEvent.keyDown(divider, { key: 'Home' })
    expect(treeWidth()).toBe(`${MIN_WORKBENCH_TREE_WIDTH}px`)

    fireEvent.keyDown(divider, { key: 'Enter' })
    expect(treeWidth()).toBe(`${DEFAULT_WORKBENCH_TREE_WIDTH}px`)
  })

  it('resizes by a pointer drag and resets on a double-click', () => {
    renderWorkbench()
    const divider = screen.getByRole('separator', { name: 'Resize the file tree' })

    fireEvent.pointerDown(divider, { button: 0, clientX: 300, pointerId: 1 })
    fireEvent.pointerMove(divider, { clientX: 340, pointerId: 1 })
    fireEvent.pointerUp(divider, { clientX: 340, pointerId: 1 })
    expect(treeWidth()).toBe(`${DEFAULT_WORKBENCH_TREE_WIDTH + 40}px`)

    // A move after the release no longer resizes.
    fireEvent.pointerMove(divider, { clientX: 500, pointerId: 1 })
    expect(treeWidth()).toBe(`${DEFAULT_WORKBENCH_TREE_WIDTH + 40}px`)

    fireEvent.doubleClick(divider)
    expect(treeWidth()).toBe(`${DEFAULT_WORKBENCH_TREE_WIDTH}px`)
  })

  it('binds a drag to the pointer that started it: a second finger neither moves nor ends it', () => {
    renderWorkbench()
    const divider = screen.getByRole('separator', { name: 'Resize the file tree' })

    fireEvent.pointerDown(divider, { button: 0, clientX: 300, pointerId: 1 })
    fireEvent.pointerDown(divider, { button: 0, clientX: 600, pointerId: 2 })
    fireEvent.pointerMove(divider, { clientX: 700, pointerId: 2 })
    fireEvent.pointerUp(divider, { clientX: 700, pointerId: 2 })
    expect(treeWidth()).toBe(`${DEFAULT_WORKBENCH_TREE_WIDTH}px`)

    fireEvent.pointerMove(divider, { clientX: 320, pointerId: 1 })
    expect(treeWidth()).toBe(`${DEFAULT_WORKBENCH_TREE_WIDTH + 20}px`)
    fireEvent.pointerUp(divider, { clientX: 320, pointerId: 1 })
    fireEvent.pointerMove(divider, { clientX: 400, pointerId: 1 })
    expect(treeWidth()).toBe(`${DEFAULT_WORKBENCH_TREE_WIDTH + 20}px`)
  })

  it('reserves a 44px touch target on a coarse pointer', () => {
    renderWorkbench()
    expect(screen.getByRole('separator', { name: 'Resize the file tree' }).className).toContain('any-pointer-coarse:w-tap')
  })

  it('leaves keys it does not handle to the browser', () => {
    renderWorkbench()
    const divider = screen.getByRole('separator', { name: 'Resize the file tree' })
    const tab = fireEvent.keyDown(divider, { key: 'Tab' })
    expect(tab).toBe(true)
    expect(treeWidth()).toBe(`${DEFAULT_WORKBENCH_TREE_WIDTH}px`)
  })
})

describe('MiddleTruncatedName', () => {
  it.each([
    ['index.ts', '.ts'],
    ['code-workbench.test.tsx', '.test.tsx'],
    ['git-sections.testkit.tsx', '.testkit.tsx'],
    ['a.very-long-middle-part.tsx', '.tsx'],
    ['Makefile', ''],
    ['.env', ''],
    ['.env.example', '.example'],
  ])('%s keeps %j whole', (name, tail) => {
    expect(nameTail(name)).toBe(tail)
  })

  it('splits the name into a truncating stem and a whole tail, with the path as its tooltip', () => {
    render(<MiddleTruncatedName name="code-workbench.test.tsx" path="packages/web/src/code-workbench.test.tsx" />)
    const name = document.querySelector('[data-slot="middle-truncated-name"]') as HTMLElement
    expect(name.title).toBe('packages/web/src/code-workbench.test.tsx')
    expect([...name.children].map((part) => part.textContent)).toEqual(['code-workbench', '.test.tsx'])
    expect(name.textContent).toBe('code-workbench.test.tsx')
  })
})
