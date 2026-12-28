// @vitest-environment node
// real-clock: finishedAt timestamps are static fixture metadata compared only against seenAt, never wall-clock time.
import { describe, expect, it } from 'vitest'
import { cardOpenPhaseSchema } from '@open-mercato/cezar-api-client/contract/cards'
import { RUN_STATUS } from '@open-mercato/cezar-api-client/contract/test-factories.testkit'

import {
  applyHostsIndexBatch,
  applyHostsIndexUsage,
  createIndexOverlay,
  mergeHostIndexSlice,
} from '@/api/runs-index-cache'
import { toGlobalTasks } from '@/lib/global-tasks'
import { isWorkingRoot, workingRoots } from '@/lib/working-run'
import { deriveHostSignals, hostSignalsEqual, hostSignalsFromResponse } from '@/lib/host-signals'
import {
  makeHostRunEntry,
  makeHostRunsIndexState,
  makeHostRunSummary,
  makeHostsRunsIndexResponse,
  makeHostsSignalsResponse,
} from '@/test/multi-host.testkit'

describe('host-signals', () => {
  it('counts the same indexed roots as In flight even when only an optional card becomes blocking', () => {
    const optional = { id: 'check', kind: 'manual', title: 'Check', authority: 'supervisor', blocking: false, phase: cardOpenPhaseSchema.enum.open, notify: 'while-open' } as const
    const parent = makeHostRunEntry('alpha', 'api', 'parent', { status: RUN_STATUS.done })
    const worker = makeHostRunEntry('alpha', 'api', 'child', { delegation: { role: 'worker', parentRunId: parent.id } })
    expect(workingRoots([parent, worker])).toEqual([parent])
    // The host index carries the finished parent but not its worker.
    const index = makeHostsRunsIndexResponse({
      hosts: [makeHostRunsIndexState('alpha')],
      runs: [parent, makeHostRunEntry('alpha', 'api', 'live', { openCards: [optional] })],
    })
    const rows = toGlobalTasks([], [], { ...index, projectsByHost: new Map() }).filter(task => isWorkingRoot(task.run))
    expect(rows.map(task => task.run.id)).toEqual(['live'])
    const before = deriveHostSignals(index)
    expect(before.inFlight?.get('alpha')).toBe(rows.length)
    expect(before.byHost.get('alpha')?.get('api')).toMatchObject({ needsYou: 1, inMotion: 0 })
    const run = makeHostRunSummary('live', { openCards: [{ ...optional, blocking: true }] })
    const after = deriveHostSignals(applyHostsIndexBatch(index, [
      { type: 'change', change: { type: 'run', hostId: 'alpha', project: 'api', seq: 11, run } },
    ]).index)
    expect(after.byHost).toEqual(before.byHost)
    expect(after.inFlight?.get('alpha')).toBe(0)
    expect(hostSignalsEqual(before, after)).toBe(false)
  })

  it('counts only connected, loaded, non-stale hosts and skips archived and worker runs', () => {
    const index = makeHostsRunsIndexResponse({
      hosts: [
        makeHostRunsIndexState('alpha', { state: 'connected', loaded: true, stale: false }),
        makeHostRunsIndexState('beta', { state: 'connected', loaded: true, stale: true }),
        makeHostRunsIndexState('gamma', { state: 'unreachable', loaded: true, stale: true }),
        makeHostRunsIndexState('delta', { state: 'connected', loaded: false, stale: false }),
        makeHostRunsIndexState('idle-host', { state: 'connected', loaded: true, stale: false }),
      ],
      runs: [
        makeHostRunEntry('alpha', 'api', 'r1', { status: RUN_STATUS.waiting }),
        makeHostRunEntry('alpha', 'api', 'r2', { status: RUN_STATUS.running }),
        makeHostRunEntry('alpha', 'api', 'r3', { status: RUN_STATUS.failed, finishedAt: '2026-09-27T11:00:00Z' }),
        makeHostRunEntry('alpha', 'api', 'r4', { status: RUN_STATUS.done, finishedAt: '2026-09-27T11:05:00Z' }),
        makeHostRunEntry('alpha', 'api', 'r5', { status: RUN_STATUS.waiting, archived: true }),
        makeHostRunEntry('alpha', 'api', 'r6', { status: RUN_STATUS.waiting, delegation: { role: 'worker', parentRunId: 'r2' } }),
        makeHostRunEntry('beta', 'web', 'b1', { status: RUN_STATUS.waiting }),
        makeHostRunEntry('gamma', 'web', 'g1', { status: RUN_STATUS.waiting }),
        makeHostRunEntry('delta', 'web', 'd1', { status: RUN_STATUS.waiting }),
      ],
    })

    const snap = deriveHostSignals(index)
    expect([...snap.knownHosts]).toEqual(['alpha', 'idle-host'])
    expect(snap.byHost.get('alpha')?.get('api')).toEqual({
      needsYou: 1,
      failedUnread: 1,
      failedUnreadSince: '2026-09-27T11:00:00Z',
      inMotion: 1,
      finishedUnread: 1,
    })
    expect(snap.byHost.has('beta')).toBe(false)
    expect(snap.byHost.has('gamma')).toBe(false)
    expect(snap.byHost.has('delta')).toBe(false)
    expect(snap.byHost.has('idle-host')).toBe(false)
  })

  it('keeps cached host maps across usage ticks and updates incrementally on row changes and slice merges', () => {
    const initial = makeHostsRunsIndexResponse({
      hosts: [
        makeHostRunsIndexState('alpha', { state: 'connected', loaded: true, stale: false }),
        makeHostRunsIndexState('beta', { state: 'connected', loaded: true, stale: false }),
      ],
      runs: [
        makeHostRunEntry('alpha', 'api', 'r1', { status: RUN_STATUS.running }),
        makeHostRunEntry('beta', 'web', 'b1', { status: RUN_STATUS.waiting }),
      ],
    })

    const snap0 = deriveHostSignals(initial)
    expect(snap0.byHost.get('alpha')?.get('api')).toEqual({ needsYou: 0, failedUnread: 0, inMotion: 1, finishedUnread: 0 })

    // Usage tick: O(1) carry-forward preserves identical inner project map reference and equality.
    const afterUsage = applyHostsIndexUsage(initial, 'alpha', 'api', { r1: { cpuPct: 42, rssBytes: 1024, procCount: 1 } })
    const snap1 = deriveHostSignals(afterUsage)
    expect(hostSignalsEqual(snap0, snap1)).toBe(true)
    expect(snap1.byHost.get('alpha')).toBe(snap0.byHost.get('alpha'))

    // Row transition running -> waiting updates alpha only, preserving beta map reference.
    const afterAsk = applyHostsIndexBatch(afterUsage, [
      { type: 'change', change: { type: 'run', hostId: 'alpha', project: 'api', seq: 11, run: makeHostRunSummary('r1', { status: RUN_STATUS.waiting }) } },
    ]).index
    const snap2 = deriveHostSignals(afterAsk)
    expect(hostSignalsEqual(snap1, snap2)).toBe(false)
    expect(snap2.byHost.get('alpha')?.get('api')).toEqual({ needsYou: 1, failedUnread: 0, inMotion: 0, finishedUnread: 0 })
    expect(snap2.byHost.get('beta')).toBe(snap0.byHost.get('beta'))

    // Deleting r1 and adding r2 for the same host in ONE batch must not drop the host map.
    const afterSwapInOneBatch = applyHostsIndexBatch(afterAsk, [
      { type: 'change', change: { type: 'deleted', hostId: 'alpha', project: 'api', seq: 12, id: 'r1' } },
      { type: 'change', change: { type: 'run', hostId: 'alpha', project: 'api', seq: 13, run: makeHostRunSummary('r2', { status: RUN_STATUS.running }) } },
    ]).index
    expect(deriveHostSignals(afterSwapInOneBatch).byHost.get('alpha')?.get('api')).toEqual({
      needsYou: 0, failedUnread: 0, inMotion: 1, finishedUnread: 0,
    })

    // Deleting r1 clears alpha's entry cleanly.
    const afterDelete = applyHostsIndexBatch(afterAsk, [
      { type: 'change', change: { type: 'deleted', hostId: 'alpha', project: 'api', seq: 12, id: 'r1' } },
    ]).index
    const snap3 = deriveHostSignals(afterDelete)
    expect(snap3.byHost.has('alpha')).toBe(false)
    expect(snap3.knownHosts.has('alpha')).toBe(true)

    // Per-host slice merge replaces only beta while keeping alpha's known state.
    const slice = makeHostsRunsIndexResponse({
      hosts: [makeHostRunsIndexState('beta', { state: 'connected', loaded: true, stale: false })],
      runs: [makeHostRunEntry('beta', 'web', 'b2', { status: RUN_STATUS.waiting }), makeHostRunEntry('beta', 'web', 'b3', { status: RUN_STATUS.waiting })],
      eventSeq: 15,
    })
    const merged = mergeHostIndexSlice(afterDelete, slice, 'beta', createIndexOverlay()).index
    const snap4 = deriveHostSignals(merged)
    expect(snap4.inFlight?.get('beta')).toBe(0)
    expect(snap4.byHost.get('beta')?.get('web')?.needsYou).toBe(2)
    expect(snap4.byHost.has('alpha')).toBe(false)
  })

  it('keeps the longest wait and the oldest failure right across a batch that ends and starts waits', () => {
    const at = (hour: number) => `2026-12-20T0${hour}:00:00.000Z`
    const waiting = (since: string) => ({ status: RUN_STATUS.waiting, hasPendingPermission: true, permissionSince: since })
    const failed = (finishedAt: string) => ({ status: RUN_STATUS.failed, finishedAt })
    const index = makeHostsRunsIndexResponse({
      hosts: [makeHostRunsIndexState('alpha')],
      runs: [
        makeHostRunEntry('alpha', 'api', 'w1', waiting(at(1))),
        makeHostRunEntry('alpha', 'api', 'w2', waiting(at(3))),
        makeHostRunEntry('alpha', 'api', 'f1', failed(at(2))),
        makeHostRunEntry('alpha', 'api', 'f2', failed(at(5))),
      ],
    })
    expect(deriveHostSignals(index).byHost.get('alpha')?.get('api')).toEqual({
      needsYou: 2, needsYouSince: at(1), failedUnread: 2, failedUnreadSince: at(2), inMotion: 0, finishedUnread: 0,
    })
    const change = (seq: number, id: string, over: Parameters<typeof makeHostRunSummary>[1]) =>
      ({ type: 'change', change: { type: 'run', hostId: 'alpha', project: 'api', seq, run: makeHostRunSummary(id, over) } } as const)
    const next = applyHostsIndexBatch(index, [
      change(11, 'w1', { status: RUN_STATUS.running }),
      change(12, 'w3', waiting(at(2))),
      change(13, 'f1', { ...failed(at(2)), seenAt: at(6) }),
      change(14, 'w2', { status: RUN_STATUS.running }),
    ]).index
    const updated = deriveHostSignals(next).byHost.get('alpha')?.get('api')
    expect(updated).toEqual({
      needsYou: 1, needsYouSince: at(2), failedUnread: 1, failedUnreadSince: at(5), inMotion: 2, finishedUnread: 0,
    })
    // The incremental answer is the one a fresh index derives.
    expect(updated).toEqual(deriveHostSignals({ ...next, runs: [...next.runs] }).byHost.get('alpha')?.get('api'))
  })

  it('builds HostSignalsSnapshot from GET /api/v1/hosts/signals and compares local signals in hostSignalsEqual', () => {
    const snapA = hostSignalsFromResponse(makeHostsSignalsResponse({
      localKnown: true,
      localSignals: {
        cezar: { needsYou: 2, failedUnread: 0, inMotion: 1, finishedUnread: 0 },
        idleProj: { needsYou: 0, failedUnread: 0, inMotion: 0, finishedUnread: 0 },
      },
      hosts: [
        { id: 'alpha', state: 'connected', known: true, signals: { api: { needsYou: 0, failedUnread: 1, inMotion: 0, finishedUnread: 2 } } },
        { id: 'beta', state: 'connected', known: true, signals: {} },
        { id: 'gamma', state: 'paused', known: false, signals: { ignored: { needsYou: 5, failedUnread: 0, inMotion: 0, finishedUnread: 0 } } },
      ],
    }))
    expect(snapA.local?.known).toBe(true)
    expect(snapA.local?.byProject.get('cezar')).toEqual({ needsYou: 2, failedUnread: 0, inMotion: 1, finishedUnread: 0 })
    expect(snapA.local?.byProject.has('idleProj')).toBe(false)
    expect([...snapA.knownHosts]).toEqual(['alpha', 'beta'])
    expect(snapA.byHost.get('alpha')?.get('api')).toEqual({ needsYou: 0, failedUnread: 1, inMotion: 0, finishedUnread: 2 })
    expect(snapA.byHost.has('beta')).toBe(false)
    expect(snapA.byHost.has('gamma')).toBe(false)

    const snapSame = hostSignalsFromResponse(makeHostsSignalsResponse({
      localKnown: true,
      localSignals: { cezar: { needsYou: 2, failedUnread: 0, inMotion: 1, finishedUnread: 0 } },
      hosts: [
        { id: 'alpha', state: 'connected', known: true, signals: { api: { needsYou: 0, failedUnread: 1, inMotion: 0, finishedUnread: 2 } } },
        { id: 'beta', state: 'connected', known: true, signals: {} },
      ],
    }))
    expect(hostSignalsEqual(snapA, snapSame)).toBe(true)

    const snapLocalChanged = hostSignalsFromResponse(makeHostsSignalsResponse({
      localKnown: true,
      localSignals: { cezar: { needsYou: 3, failedUnread: 0, inMotion: 1, finishedUnread: 0 } },
      hosts: [
        { id: 'alpha', state: 'connected', known: true, signals: { api: { needsYou: 0, failedUnread: 1, inMotion: 0, finishedUnread: 2 } } },
        { id: 'beta', state: 'connected', known: true, signals: {} },
      ],
    }))
    expect(hostSignalsEqual(snapA, snapLocalChanged)).toBe(false)

    const snapLocalUnknown = hostSignalsFromResponse(makeHostsSignalsResponse({
      localKnown: false,
      localSignals: { cezar: { needsYou: 2, failedUnread: 0, inMotion: 1, finishedUnread: 0 } },
    }))
    expect(snapLocalUnknown.local?.known).toBe(false)
    expect(snapLocalUnknown.local?.byProject.size).toBe(0)
    expect(hostSignalsEqual(snapA, snapLocalUnknown)).toBe(false)
  })
})
