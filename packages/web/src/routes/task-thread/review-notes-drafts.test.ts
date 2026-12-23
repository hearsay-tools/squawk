// @vitest-environment jsdom -- uses Testing Library renderHook
import { act, renderHook } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'

import {
  clearReviewNotesDraft,
  resetReviewNotesDrafts,
  reviewNotesDraft,
  updateReviewNotesDraft,
  useReviewNotesDraft,
} from './review-notes-drafts'
import { hasUnsentInput } from '@/lib/version-reload'

afterEach(() => resetReviewNotesDrafts())

describe('review notes drafts', () => {
  it('keeps each task’s box and notes apart', () => {
    updateReviewNotesDraft('a', { open: true, notes: 'fix a' })
    expect(reviewNotesDraft('a')).toEqual({ open: true, notes: 'fix a' })
    expect(reviewNotesDraft('b')).toEqual({ open: false, notes: '' })
  })

  it('a hook that mounts again reads the draft an earlier mount wrote', () => {
    const first = renderHook(() => useReviewNotesDraft('a'))
    act(() => first.result.current.update({ open: true }))
    act(() => first.result.current.update({ notes: 'keep me' }))
    first.unmount()
    const second = renderHook(() => useReviewNotesDraft('a'))
    expect(second.result.current.open).toBe(true)
    expect(second.result.current.notes).toBe('keep me')
  })

  it('holds a reload while any task’s notes hold text, with no panel mounted', () => {
    expect(hasUnsentInput()).toBe(false)
    updateReviewNotesDraft('a', { open: true })
    expect(hasUnsentInput()).toBe(false)
    updateReviewNotesDraft('a', { notes: 'keep' })
    updateReviewNotesDraft('b', { notes: 'also' })
    expect(hasUnsentInput()).toBe(true)
    clearReviewNotesDraft('a')
    expect(hasUnsentInput()).toBe(true)
    updateReviewNotesDraft('b', { notes: '  ' })
    expect(hasUnsentInput()).toBe(false)
  })

  it('clear folds the box and drops the notes for every reader', () => {
    const view = renderHook(() => useReviewNotesDraft('a'))
    act(() => view.result.current.update({ open: true, notes: 'x' }))
    act(() => clearReviewNotesDraft('a'))
    expect(view.result.current.open).toBe(false)
    expect(view.result.current.notes).toBe('')
  })
})
