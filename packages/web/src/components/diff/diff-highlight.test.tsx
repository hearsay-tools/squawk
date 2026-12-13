import { act, cleanup, render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'

import { highlight, highlightSync, type SynHighlight } from '@/lib/highlighter'
import { Diff } from './diff'
import type { DiffFileChange } from './types'

// Control grammar arrival, not language detection, the renderer or word diff.
vi.mock(import('@/lib/highlighter'), async (original) => ({
  ...await original(),
  highlight: vi.fn(),
  highlightSync: vi.fn(() => null),
}))

afterEach(() => {
  cleanup()
  vi.resetAllMocks()
  window.history.replaceState({}, '', '/')
})

const file: DiffFileChange = {
  path: 'a.ts', status: 'modified', adds: 1, dels: 1,
  patch: '@@ -1 +1 @@\n-const two = 2\n+const two = 3\n',
}
const syntax: SynHighlight = {
  tokens: ['2', '3'].map((value) => [
    { content: 'const', color: 'var(--syn-key)' }, { content: ' two = ' }, { content: value, color: 'var(--syn-num)' },
  ]),
  fg: 'var(--syn-var)', bg: 'transparent',
}
const containment = '[&>*]:[content-visibility:auto]'

function delayHighlight() {
  let resolve!: (result: SynHighlight) => void
  vi.mocked(highlight).mockReturnValue(new Promise((done) => { resolve = done }))
  return (result: SynHighlight) => act(async () => { resolve(result) })
}

function rows() {
  return document.querySelector<HTMLElement>('[data-slot="diff-rows"]')!
}

// Chrome's accessibility tree can stall if highlighting rewrites skipped rows.
// This pins the order of the DOM updates, not Chrome's accessibility behavior.
it.each(['unified', 'split'] as const)('contains %s rows only once their tokens arrive', async (mode) => {
  const finish = delayHighlight()
  const { rerender } = render(<Diff files={[file]} mode={mode} />)
  await screen.findByText(file.path)
  const group = rows()
  const card = group.closest('[data-slot="diff-file-slot"]')!
  const added = group.querySelector('[data-line="add"]')!
  const gutter = added.querySelector('[data-slot="diff-gutter"]')!
  const code = added.lastElementChild!
  const text = group.textContent
  expect(card.className).toContain('[content-visibility:auto]')
  expect(group.className).toContain('[&>*]:[contain-intrinsic-block-size:auto_20px]')
  if (mode === 'unified') expect(group.style.minInlineSize).toMatch(/^calc\(\d+ch \+ 7rem\)$/)
  expect(code.textContent).toBe('const two = 3')
  expect(code.querySelector('[data-word="add"]')?.textContent).toBe('3')
  expect(group.className).not.toContain(containment)

  rerender(<Diff files={[file]} mode={mode} totals={false} />)
  expect(rows().className).not.toContain(containment)
  await finish(syntax)
  expect(rows()).toBe(group)
  expect(group.className).toContain(containment)
  expect(group.textContent).toBe(text)
  expect(group.querySelector('[data-line="add"]')).toBe(added)
  expect(added.querySelector('[data-slot="diff-gutter"]')).toBe(gutter)
  expect(added.lastElementChild).toBe(code)
  expect(group.querySelector('[data-word="del"]')?.textContent).toBe('2')
  expect(code.querySelector('[data-word="add"]')?.textContent).toBe('3')
  expect(code.querySelector('[data-word="add"]')?.getAttribute('style')).toContain('var(--syn-num)')
})

it('contains rows when a cold grammar falls back to plaintext', async () => {
  const finish = delayHighlight()
  render(<Diff files={[file]} />)
  await screen.findByText(file.path)
  expect(rows().className).not.toContain(containment)
  await finish({ ...syntax, tokens: ['2', '3'].map((value) => [{ content: `const two = ${value}` }]) })
  expect(rows().className).toContain(containment)
  expect(rows().querySelector('[data-word="add"]')?.textContent).toBe('3')
})

it('contains warm rows immediately, before the async result', async () => {
  delayHighlight()
  vi.mocked(highlightSync).mockReturnValue(syntax)
  render(<Diff files={[file]} />)
  await screen.findByText(file.path)
  expect(rows().className).toContain(containment)
  expect(rows().querySelector('[style*="--syn-num"]')).not.toBeNull()
})

it.each([
  { path: 'a.unknown', patch: file.patch, adds: 1, dels: 1 },
  { path: 'big.ts', patch: `@@ -0,0 +1,1501 @@\n${'+line\n'.repeat(1501)}`, adds: 1501, dels: 0 },
])('contains $path immediately without requesting a grammar', async (change) => {
  // jsdom has no viewport for virtualized cards. Exercise the same row renderer directly.
  window.history.replaceState({}, '', '/?diff=flat')
  render(<Diff files={[{ ...file, ...change }]} />)
  await screen.findByText(change.path)
  expect(rows().className).toContain(containment)
  expect(highlight).not.toHaveBeenCalled()
  expect(highlightSync).not.toHaveBeenCalled()
})
