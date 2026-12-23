// @vitest-environment jsdom -- uses localStorage
import { afterEach, describe, expect, it, vi } from 'vitest'

import { hostStorageKey } from './host-storage'
import { RUNNER_PILL_SHOWN_STORAGE_KEY, readStoredRunnerPillShown, writeStoredRunnerPillShown } from './runner-pill-shown'

afterEach(() => {
  localStorage.removeItem(hostStorageKey(RUNNER_PILL_SHOWN_STORAGE_KEY))
  vi.restoreAllMocks()
})

describe('runner pill hint', () => {
  it('holds the slot on a first visit', () => {
    expect(readStoredRunnerPillShown()).toBe(true)
  })

  it('reads back the last settled answer', () => {
    writeStoredRunnerPillShown(false)
    expect(readStoredRunnerPillShown()).toBe(false)
    writeStoredRunnerPillShown(true)
    expect(readStoredRunnerPillShown()).toBe(true)
  })

  it('holds the slot when storage cannot be read, and ignores a failed write', () => {
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => { throw new Error('denied') })
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('denied') })
    expect(() => writeStoredRunnerPillShown(false)).not.toThrow()
    expect(readStoredRunnerPillShown()).toBe(true)
  })
})
