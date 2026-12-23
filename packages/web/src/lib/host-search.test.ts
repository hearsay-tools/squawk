// @vitest-environment node
// real-clock: createdAt strings are static sort keys, never compared to wall-clock time.
import { describe, expect, it } from 'vitest'
import type { HostSearchUnanswered } from '@open-mercato/cezar-api-client'

import {
  formatRemoteTruncatedLabels,
  formatUnansweredHostReason,
  formatUnansweredHostsText,
  selectExtraHostSearchHits,
} from '@/lib/host-search'
import { makeHostRunEntry, makeProject } from '@/test/multi-host.testkit'

describe('host-search helpers', () => {
  it.each([
    [{ reason: 'deadline', state: 'connected' }, 'timed out'],
    [{ reason: 'error', state: 'connected' }, 'search failed'],
    [{ reason: 'not-connected', state: 'connected' }, 'not connected'],
    [{ reason: 'not-connected', state: 'unreachable' }, 'offline'],
    [{ reason: 'not-connected', state: 'paused' }, 'paused'],
    [{ reason: 'not-connected', state: 'connecting' }, 'connecting'],
    [{ reason: 'not-connected', state: 'needs-node' }, 'needs Node.js'],
    [{ reason: 'not-connected', state: 'version-mismatch' }, 'version mismatch'],
  ] as const)('formats unanswered reason %o as %s', (entry, expected) => {
    expect(formatUnansweredHostReason(entry)).toBe(expected)
  })

  it('orders unanswered hosts alphabetically and handles empty and error states', () => {
    const unanswered: HostSearchUnanswered[] = [
      { hostId: 'zeta', label: 'Zeta Box', state: 'paused', reason: 'not-connected' },
      { hostId: 'alpha', label: 'Alpha Lab', state: 'connected', reason: 'deadline' },
      { hostId: 'beta', label: 'Beta Node', state: 'unreachable', reason: 'not-connected' },
    ]
    expect(formatUnansweredHostsText(unanswered)).toBe(
      'Not searched: Alpha Lab (timed out), Beta Node (offline), Zeta Box (paused).',
    )
    expect(formatUnansweredHostsText([])).toBeNull()
    expect(formatUnansweredHostsText(unanswered, true)).toBe('Could not search remote hosts.')
  })

  it('formats deduped remote truncated labels and selects only non-indexed, non-worker extra search hits', () => {
    const labels = formatRemoteTruncatedLabels(
      [{ hostId: 'a', projectId: 'api' }, { hostId: 'a', projectId: 'api' }, { hostId: 'b', projectId: 'missing' }],
      new Map([['a', 'Alpha'], ['b', 'Beta']]),
      new Map([['a', [makeProject('api', 'API Service')]]]),
    )
    expect(labels).toEqual(['API Service (Alpha)', 'missing (Beta)'])

    const live = makeHostRunEntry('a', 'api', 'r1', { title: 'Live title', createdAt: '2026-09-27T12:00:00Z' })
    const dup = makeHostRunEntry('a', 'api', 'r1', { title: 'Stale search copy', createdAt: '2026-09-27T12:00:00Z' })
    const older = makeHostRunEntry('a', 'api', 'r-old', { title: 'Archived hit', archived: true, createdAt: '2026-09-27T08:00:00Z' })
    const otherHost = makeHostRunEntry('b', 'api', 'b-old', { title: 'Other host hit', archived: true, createdAt: '2026-09-27T09:00:00Z' })
    const worker = makeHostRunEntry('a', 'api', 'w1', { delegation: { role: 'worker', parentRunId: 'r1' } })
    expect(selectExtraHostSearchHits([dup, older, otherHost, worker], [live]).map((r) => `${r.hostId}/${r.id}`)).toEqual(['b/b-old', 'a/r-old'])
    expect(selectExtraHostSearchHits([dup, older, otherHost], [live], ['a']).map((r) => r.id)).toEqual(['r-old'])
  })
})
