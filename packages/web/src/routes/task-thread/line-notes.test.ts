// @vitest-environment node
import { afterEach, describe, expect, it } from 'vitest'

import { addLineNote, formatLineNote } from './line-notes'
import { resetReviewNotesDrafts, reviewNotesDraft, updateReviewNotesDraft } from './review-notes-drafts'

afterEach(() => resetReviewNotesDrafts())

describe('formatLineNote', () => {
  it('points a note on a kept or added line at its new line number', () => {
    expect(formatLineNote({ path: 'src/a.ts', side: 'new', line: 42, hunk: false }, 'Rename this'))
      .toBe('- `src/a.ts:42` — Rename this')
  })

  it('points a note on a deleted line at its old line number', () => {
    expect(formatLineNote({ path: 'src/a.ts', side: 'old', line: 17, hunk: false }, 'Keep this'))
      .toBe('- `src/a.ts (old 17)` — Keep this')
  })

  it('points a hunk note at the hunk span on its side', () => {
    expect(formatLineNote({ path: 'src/a.ts', side: 'new', line: { start: 40, end: 52 }, hunk: true }, 'Split'))
      .toBe('- `src/a.ts:40-52` — Split')
    expect(formatLineNote({ path: 'src/a.ts', side: 'old', line: { start: 3, end: 9 }, hunk: true }, 'Why?'))
      .toBe('- `src/a.ts (old 3-9)` — Why?')
  })

  it('writes a one-line hunk span as one line number', () => {
    expect(formatLineNote({ path: 'a.ts', side: 'new', line: { start: 5, end: 5 }, hunk: true }, 'x'))
      .toBe('- `a.ts:5` — x')
  })

  it('keeps a multi-line note inside its list item and trims the ends', () => {
    expect(formatLineNote({ path: 'a.ts', side: 'new', line: 2, hunk: false }, '  first\nsecond\n\nthird \n'))
      .toBe('- `a.ts:2` — first\n  second\n\n  third')
  })
})

describe('addLineNote', () => {
  it('opens the Send back box with the note when the draft is empty', () => {
    addLineNote('r1', { path: 'a.ts', side: 'new', line: 2, hunk: false }, 'Fix')

    expect(reviewNotesDraft('r1')).toEqual({ open: true, notes: '- `a.ts:2` — Fix' })
  })

  it('adds the note on a new line after the text the draft already holds', () => {
    updateReviewNotesDraft('r1', { open: false, notes: 'Overall fine.\n' })

    addLineNote('r1', { path: 'a.ts', side: 'old', line: 7, hunk: false }, 'Restore')

    expect(reviewNotesDraft('r1')).toEqual({ open: true, notes: 'Overall fine.\n- `a.ts (old 7)` — Restore' })
  })

  it('separates the note from draft text that has no trailing newline', () => {
    updateReviewNotesDraft('r1', { open: true, notes: '- `a.ts:1` — One' })

    addLineNote('r1', { path: 'a.ts', side: 'new', line: 3, hunk: false }, 'Two')

    expect(reviewNotesDraft('r1').notes).toBe('- `a.ts:1` — One\n- `a.ts:3` — Two')
  })

  it('leaves other tasks’ drafts alone', () => {
    updateReviewNotesDraft('r2', { open: true, notes: 'other' })

    addLineNote('r1', { path: 'a.ts', side: 'new', line: 3, hunk: false }, 'Mine')

    expect(reviewNotesDraft('r2').notes).toBe('other')
  })
})
