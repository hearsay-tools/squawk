import type * as React from 'react'
import { cleanup, render } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'

import type { ProjectSignal } from '@/lib/project-signal'
import { AttentionBadge, FOR_YOU_CATEGORIES, attentionBadgeParts } from './signal-pill'

afterEach(cleanup)

const signal = (overrides: Partial<ProjectSignal> = {}): ProjectSignal => ({
  needsYou: 0,
  failedUnread: 0,
  inMotion: 0,
  finishedUnread: 0,
  ...overrides,
})

describe('attentionBadgeParts (hearsay-tools/squawk#4882)', () => {
  it.each([
    [signal(), { primary: null, secondary: null }],
    [signal({ needsYou: 2, failedUnread: 1, inMotion: 3, finishedUnread: 4 }), { primary: { tone: 'amber', count: 2 }, secondary: 'red' }],
    [signal({ failedUnread: 1, finishedUnread: 4 }), { primary: { tone: 'red', count: 1 }, secondary: 'green' }],
    [signal({ inMotion: 3 }), { primary: { tone: 'violet', count: 3 }, secondary: null }],
    [signal({ finishedUnread: 1 }), { primary: { tone: 'green', count: 1 }, secondary: null }],
  ])('counts the most urgent state and dots the next: %o', (input, expected) => {
    expect(attentionBadgeParts(input)).toEqual(expected)
  })

  it('reads nothing while the signal is unknown', () => {
    expect(attentionBadgeParts(null)).toEqual({ primary: null, secondary: null })
    expect(attentionBadgeParts(undefined)).toEqual({ primary: null, secondary: null })
  })

  it('limits the states to the categories it is given', () => {
    expect(attentionBadgeParts(signal({ inMotion: 3, finishedUnread: 1 }), FOR_YOU_CATEGORIES)).toEqual({ primary: null, secondary: null })
    expect(attentionBadgeParts(signal({ failedUnread: 2, inMotion: 3 }), FOR_YOU_CATEGORIES)).toEqual({ primary: { tone: 'red', count: 2 }, secondary: null })
  })
})

describe('AttentionBadge (hearsay-tools/squawk#4882)', () => {
  const renderBadge = (props: React.ComponentProps<typeof AttentionBadge>) => render(<span className="relative"><AttentionBadge {...props} /></span>)
  const count = () => document.querySelector<HTMLElement>('[data-slot="attention-count"]')
  const dot = () => document.querySelector<HTMLElement>('[data-slot="attention-dot"]')

  it('renders nothing for an idle or unknown signal', () => {
    renderBadge({ signal: signal({}) })
    expect(document.querySelector('[data-slot^="attention-"]')).toBeNull()
    cleanup()
    renderBadge({ signal: null })
    expect(document.querySelector('[data-slot^="attention-"]')).toBeNull()
  })

  it('draws one counter in its tone and one dot, both decorative and click-through', () => {
    renderBadge({ signal: signal({ needsYou: 1, inMotion: 2 }) })
    expect(count()?.textContent).toBe('1')
    expect(count()?.getAttribute('data-signal-tone')).toBe('amber')
    expect(count()?.className).toContain('bg-pending')
    expect(dot()?.getAttribute('data-signal-tone')).toBe('violet')
    expect(dot()?.className).toContain('bg-status-running')
    expect(dot()?.textContent).toBe('')
    for (const part of [count(), dot()]) {
      expect(part?.getAttribute('aria-hidden')).toBe('true')
      expect(part?.className).toContain('pointer-events-none')
    }
    expect(document.querySelectorAll('[data-slot="attention-count"]')).toHaveLength(1)
  })

  it('caps the counter at 9+ and keeps the real count in data-count', () => {
    renderBadge({ signal: signal({ failedUnread: 14 }) })
    expect(count()?.textContent).toBe('9+')
    expect(count()?.getAttribute('data-count')).toBe('14')
  })

  it('takes the surface ring and per-surface placement over the rail defaults', () => {
    renderBadge({ signal: signal({ needsYou: 1, failedUnread: 1 }), ring: 'border-card', countClassName: 'top-[3px] right-[4px]', dotClassName: 'right-[8px] bottom-[6px]' })
    expect(count()?.className).toContain('border-card')
    expect(count()?.className).toContain('top-[3px]')
    expect(count()?.className).not.toContain('-top-[6px]')
    expect(dot()?.className).toContain('border-card')
    expect(dot()?.className).toContain('bottom-[6px]')
    expect(dot()?.className).not.toContain('-bottom-[3px]')
  })
})
