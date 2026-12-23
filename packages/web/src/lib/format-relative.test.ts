// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { relativeIn } from './format-relative'

beforeEach(() => { vi.useFakeTimers({ now: new Date('2026-07-15T10:00:00Z'), toFake: ['Date'] }) })
afterEach(() => { vi.useRealTimers() })

describe('relativeIn', () => {
  const from = Date.parse('2026-07-14T12:00:00.000Z')
  it.each([NaN, Infinity, -Infinity])('shows a placeholder for invalid time %s', value => {
    expect(relativeIn(from, value)).toBe('—')
    expect(relativeIn(value, from)).toBe('—')
  })
  it.each([
    [-5_000, 'now'],
    [0, 'now'],
    [30_000, 'in <1m'],
    [12 * 60_000, 'in 12m'],
    [59 * 60_000 + 59_000, 'in 59m'],
    [3 * 3_600_000, 'in 3h'],
    [23 * 3_600_000 + 59 * 60_000, 'in 23h'],
    [2 * 86_400_000, 'in 2d'],
    [9 * 86_400_000 + 3_600_000, 'in 9d'],
  ])('%d ms ahead reads %s', (delta, text) => {
    expect(relativeIn(from, from + delta)).toBe(text)
  })
})
