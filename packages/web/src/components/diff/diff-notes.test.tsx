import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { hasUnsentInput } from '@/lib/version-reload'

import { Diff } from './diff'
import type { DiffFileChange } from './types'

afterEach(cleanup)

const MODIFIED: DiffFileChange = {
  path: 'src/a.ts',
  status: 'modified',
  adds: 1,
  dels: 1,
  patch: [
    'diff --git a/src/a.ts b/src/a.ts',
    '--- a/src/a.ts',
    '+++ b/src/a.ts',
    '@@ -3,3 +3,3 @@',
    ' const one = 1',
    '-const two = 2',
    '+const two = 3',
    ' const three = 3',
    '',
  ].join('\n'),
}

const DELETES_ONLY: DiffFileChange = {
  path: 'src/b.ts',
  status: 'modified',
  adds: 0,
  dels: 2,
  patch: ['diff --git a/src/b.ts b/src/b.ts', '@@ -7,2 +6,0 @@', '-gone one', '-gone two', ''].join('\n'),
}

async function renderDiff(ui: React.ReactElement) {
  const view = render(ui)
  await screen.findByText('src/a.ts')
  return view
}

/** jsdom applies no CSS, so the phone's single number column is in the tree beside the two
 *  desktop columns; the first match is the desktop one. */
const noteButton = (name: string) => screen.getAllByRole('button', { name })[0]!

describe('Diff line notes', () => {
  it('holds a reload while a note box holds text, even when its row is not mounted', async () => {
    const { rerender } = await renderDiff(<Diff files={[MODIFIED]} onNote={vi.fn()} />)
    // An empty root: only a self-reported draft counts, as when the file card is collapsed.
    const nothingMounted = document.createElement('div')

    fireEvent.click(noteButton('Add a note on line 4'))
    expect(hasUnsentInput(nothingMounted)).toBe(false)
    fireEvent.change(screen.getByRole('textbox', { name: 'Note on line 4 of src/a.ts' }), { target: { value: 'Use a constant' } })
    expect(hasUnsentInput(nothingMounted)).toBe(true)

    const toggle = screen.getByRole('button', { name: /src\/a.ts/ })
    fireEvent.click(toggle)
    expect(screen.queryByRole('textbox')).toBeNull()
    expect(hasUnsentInput(nothingMounted)).toBe(true)
    fireEvent.click(toggle)
    expect((screen.getByRole('textbox') as HTMLTextAreaElement).value).toBe('Use a constant')

    const onNote = vi.fn()
    rerender(<Diff files={[MODIFIED]} onNote={onNote} />)
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    expect(onNote).toHaveBeenCalledWith(expect.objectContaining({ line: 4 }), 'Use a constant')
    expect(hasUnsentInput(nothingMounted)).toBe(false)
  })


  it('keeps plain line numbers and hunk headers when the consumer takes no notes', async () => {
    await renderDiff(<Diff files={[MODIFIED]} />)

    expect(document.querySelector('button[data-slot="diff-gutter"]')).toBeNull()
    expect(document.querySelector('[data-slot="diff-hunk"]')?.tagName).toBe('DIV')
    expect(screen.queryByRole('button', { name: /Add a note/ })).toBeNull()
  })

  it('makes each line number and hunk header a note button, one per line on the counting side', async () => {
    await renderDiff(<Diff files={[MODIFIED]} onNote={vi.fn()} />)

    expect(screen.getByRole('button', { name: 'Add a note on this hunk' })).not.toBeNull()
    // Desktop column + phone column for each line; a kept line's old number stays plain text.
    expect(screen.getAllByRole('button', { name: 'Add a note on line 3' })).toHaveLength(2)
    expect(screen.getAllByRole('button', { name: 'Add a note on old line 4' })).toHaveLength(2)
    expect(screen.getAllByRole('button', { name: 'Add a note on line 4' })).toHaveLength(2)
    expect(screen.queryByRole('button', { name: 'Add a note on old line 3' })).toBeNull()
  })

  it('opens a focused note box under the clicked line and saves its anchor and text', async () => {
    const onNote = vi.fn()
    await renderDiff(<Diff files={[MODIFIED]} onNote={onNote} />)

    fireEvent.click(noteButton('Add a note on line 4'))

    const field = screen.getByRole('textbox', { name: 'Note on line 4 of src/a.ts' })
    expect(document.activeElement).toBe(field)
    const editor = field.closest('[data-slot="diff-note-editor"]')!
    expect(editor.previousElementSibling?.getAttribute('data-line')).toBe('add')
    const save = screen.getByRole('button', { name: 'Save' }) as HTMLButtonElement
    expect(save.disabled).toBe(true)

    fireEvent.change(field, { target: { value: 'Use a constant' } })
    fireEvent.click(save)

    expect(onNote).toHaveBeenCalledWith({ path: 'src/a.ts', side: 'new', line: 4, hunk: false }, 'Use a constant')
    expect(document.querySelector('[data-slot="diff-note-editor"]')).toBeNull()
  })

  it('cannot save a note of only spaces', async () => {
    const onNote = vi.fn()
    await renderDiff(<Diff files={[MODIFIED]} onNote={onNote} />)
    fireEvent.click(noteButton('Add a note on line 3'))
    const field = screen.getByRole('textbox')

    fireEvent.change(field, { target: { value: '   ' } })
    fireEvent.keyDown(field, { key: 'Enter', ctrlKey: true })

    expect((screen.getByRole('button', { name: 'Save' }) as HTMLButtonElement).disabled).toBe(true)
    expect(onNote).not.toHaveBeenCalled()
    expect(screen.getByRole('textbox')).not.toBeNull()
  })

  it('anchors a deleted line at its old number', async () => {
    const onNote = vi.fn()
    await renderDiff(<Diff files={[MODIFIED]} onNote={onNote} />)

    fireEvent.click(noteButton('Add a note on old line 4'))
    fireEvent.change(screen.getByRole('textbox', { name: 'Note on old line 4 of src/a.ts' }), { target: { value: 'Keep' } })
    fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Enter', metaKey: true })

    expect(onNote).toHaveBeenCalledWith({ path: 'src/a.ts', side: 'old', line: 4, hunk: false }, 'Keep')
  })

  it('anchors a hunk at its new-side span, or its old-side span when it only deletes', async () => {
    const onNote = vi.fn()
    await renderDiff(<Diff files={[MODIFIED, DELETES_ONLY]} onNote={onNote} />)
    const [first, second] = screen.getAllByRole('button', { name: 'Add a note on this hunk' })

    fireEvent.click(first!)
    fireEvent.change(screen.getByRole('textbox', { name: 'Note on lines 3–5 of src/a.ts' }), { target: { value: 'A' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    fireEvent.click(second!)
    fireEvent.change(screen.getByRole('textbox', { name: 'Note on lines 7–8 of src/b.ts' }), { target: { value: 'B' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))

    expect(onNote.mock.calls).toEqual([
      [{ path: 'src/a.ts', side: 'new', line: { start: 3, end: 5 }, hunk: true }, 'A'],
      [{ path: 'src/b.ts', side: 'old', line: { start: 7, end: 8 }, hunk: true }, 'B'],
    ])
  })

  it('drops the note on Cancel and on Escape without saving it', async () => {
    const onNote = vi.fn()
    await renderDiff(<Diff files={[MODIFIED]} onNote={onNote} />)

    fireEvent.click(noteButton('Add a note on line 3'))
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'draft' } })
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(screen.queryByRole('textbox')).toBeNull()

    fireEvent.click(noteButton('Add a note on line 3'))
    expect((screen.getByRole('textbox') as HTMLTextAreaElement).value).toBe('')
    fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Escape' })
    expect(screen.queryByRole('textbox')).toBeNull()
    expect(onNote).not.toHaveBeenCalled()
  })

  it('keeps a half-written note through a refetch and a switch to split view', async () => {
    const { rerender } = await renderDiff(<Diff files={[MODIFIED]} onNote={vi.fn()} />)
    fireEvent.click(noteButton('Add a note on old line 4'))
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'half' } })

    rerender(<Diff files={[{ ...MODIFIED }]} onNote={vi.fn()} mode="split" />)

    expect((screen.getByRole('textbox', { name: 'Note on old line 4 of src/a.ts' }) as HTMLTextAreaElement).value).toBe('half')
    expect(screen.getByRole('textbox').closest('[data-slot="diff-note-editor"]')?.previousElementSibling?.getAttribute('data-slot')).toBe('diff-pair')
  })

  it('makes only the counting side a button in split view', async () => {
    await renderDiff(<Diff files={[MODIFIED]} onNote={vi.fn()} mode="split" />)

    expect(screen.getAllByRole('button', { name: 'Add a note on line 3' })).toHaveLength(1)
    expect(screen.getAllByRole('button', { name: 'Add a note on old line 4' })).toHaveLength(1)
    expect(screen.getAllByRole('button', { name: 'Add a note on line 4' })).toHaveLength(1)
  })
})
