// @vitest-environment node
import { afterEach, describe, expect, it } from 'vitest'

import type { MobileProjectNav } from '@/components/mobile-projects'
import { RUN_STATUS } from '@open-mercato/cezar-api-client/contract/test-factories.testkit'
import { toGlobalTasks } from '@/lib/global-tasks'
import { deriveHostSignals, hostSignalsEqual, hostSignalsFromResponse } from '@/lib/host-signals'
import { initHostContext, resetHostContextForTests } from '@/lib/host-context'
import type { ProjectSignal } from '@/lib/project-signal'
import { elsewhereSignal } from '@/lib/station-model'
import { otherHostCounts, scopedSignal, type SignalScope } from '@/lib/signal-scope'
import { makeHostProjectsEntry, makeHostRunEntry, makeHostRunsIndexState, makeHostsRunsIndexResponse, makeProject } from '@/test/multi-host.testkit'

afterEach(() => { resetHostContextForTests() })

const needs = (needsYou: number): ProjectSignal => ({ needsYou, failedUnread: 0, inMotion: 0, finishedUnread: 0 })

/** The open server holds api (2) and web (1). The project switch also lists This server's cezar (3,
 *  under /h/<hostId>/ only), connected host alpha's api (5), connected host beta (2) and
 *  disconnected host gamma (7), which never counts. */
const nav = (): MobileProjectNav => ({
  projects: [makeProject('api', 'API'), makeProject('web', 'Web')],
  signals: new Map([['api', needs(2)], ['web', needs(1)]]),
  hostsData: {
    localProjects: [makeProject('cezar', 'cezar')],
    hosts: [
      makeHostProjectsEntry('alpha', 'connected', [makeProject('api', 'API')], 'Alpha'),
      makeHostProjectsEntry('beta', 'connected', [makeProject('beta-app', 'Beta App')], 'Beta'),
      makeHostProjectsEntry('gamma', 'unreachable', [makeProject('gamma-app', 'Gamma App')], 'Gamma'),
    ],
    hostSignals: {
      local: { known: true, byProject: new Map([['cezar', needs(3)]]) },
      knownHosts: new Set(['alpha', 'beta', 'gamma']),
      byHost: new Map([
        ['alpha', new Map([['api', needs(5)]])],
        ['beta', new Map([['beta-app', needs(2)]])],
        ['gamma', new Map([['gamma-app', needs(7)]])],
      ]),
    },
  },
})

describe('scopedSignal: one scope per count (hearsay-tools/squawk#4882)', () => {
  // Root: the open server is This server, alpha and beta are other hosts. Under /h/alpha/ the
  // open server is alpha, so This server and beta are the other hosts.
  const cases: { scope: SignalScope; root: number | null; host: number | null; why: string }[] = [
    { scope: { kind: 'workspaceNeedsYou' }, root: 3, host: 3, why: 'Needs you counts only the open server at root and under a host prefix' },
    { scope: { kind: 'elsewhere', except: null }, root: 3 + 5 + 2, host: 3 + 3 + 2, why: 'the elsewhere chip on a global route' },
    { scope: { kind: 'elsewhere', except: 'api' }, root: 1 + 5 + 2, host: 1 + 3 + 2, why: 'the elsewhere chip on api' },
    { scope: { kind: 'otherHosts' }, root: 5 + 2, host: 3 + 2, why: 'never the projects of the open server' },
  ]
  for (const prefix of ['root', 'host'] as const) {
    it.each(cases)(`${prefix}: $scope.kind $why`, ({ scope, root, host }) => {
      if (prefix === 'host') initHostContext({ pathname: '/h/alpha/tools' })
      expect(scopedSignal(nav(), scope)?.needsYou ?? null).toBe(prefix === 'root' ? root : host)
    })
  }

  it('counts local and other known hosts under a host prefix, never a partial sum from older servers', () => {
    initHostContext({ pathname: '/h/alpha/working' })
    const directory = nav()
    const summary = (local?: number, beta?: number) => hostSignalsFromResponse({
      local: { known: true, signals: { cezar: needs(3) }, inFlight: local },
      hosts: [
        { id: 'alpha', state: 'connected', known: true, signals: {} },
        { id: 'beta', state: 'connected', known: true, signals: {}, inFlight: beta },
      ],
    })
    const counts = (local?: number, beta?: number) => {
      const current = { ...directory, hostsData: { ...directory.hostsData!, hostSignals: summary(local, beta) } }
      expect(elsewhereSignal(current, null)).toEqual({ needsYou: 3, failedUnread: 0, finishedUnread: 0 })
      return otherHostCounts(current, true)?.inFlight
    }
    expect(counts(1, 2)).toBe(3)
    expect(counts(1, 0)).toBe(1)
    expect(counts(1)).toBeUndefined()
    expect(counts(undefined, 2)).toBeUndefined()
    expect(hostSignalsEqual(summary(1, 0), summary(1))).toBe(false)
    expect(hostSignalsEqual(summary(0, 1), summary(1, 1))).toBe(false)
  })

  it('is unknown, not zero, until the runs index has loaded, in every scope', () => {
    for (const { scope } of cases) {
      expect(scopedSignal({ ...nav(), signals: null }, scope)).toBeNull()
      expect(scopedSignal(null, scope)).toBeNull()
    }
  })

  it('leaves a stale host out of the elsewhere count, though All tasks still lists its rows', () => {
    // alpha is connected and known; delta disconnected after it loaded, so the index keeps its
    // last rows and marks it stale. All tasks shows delta's waiting task with a stale marker; no
    // attention count can confirm it, so the menu button skips it.
    const index = makeHostsRunsIndexResponse({
      hosts: [makeHostRunsIndexState('alpha'), makeHostRunsIndexState('delta', { state: 'unreachable', stale: true })],
      runs: [
        makeHostRunEntry('alpha', 'api', 'a1', { status: RUN_STATUS.waiting }),
        makeHostRunEntry('delta', 'ops', 'd1', { status: RUN_STATUS.waiting }),
      ],
    })
    const listed = toGlobalTasks([], [], { runs: index.runs, hosts: index.hosts, projectsByHost: new Map() })
    expect(listed.map((task) => [task.run.id, task.hostStale ?? false])).toEqual(expect.arrayContaining([['a1', false], ['d1', true]]))
    const withStale: MobileProjectNav = {
      projects: [makeProject('api', 'API')],
      signals: new Map([['api', needs(2)]]),
      hostsData: {
        localProjects: [],
        hosts: [
          makeHostProjectsEntry('alpha', 'connected', [makeProject('api', 'API')], 'Alpha'),
          makeHostProjectsEntry('delta', 'connected', [makeProject('ops', 'Ops')], 'Delta'),
        ],
        hostSignals: deriveHostSignals(index),
      },
    }
    expect(scopedSignal(withStale, { kind: 'workspaceNeedsYou' })?.needsYou).toBe(2)
    expect(scopedSignal(withStale, { kind: 'elsewhere', except: null })?.needsYou).toBe(2 + 1)
  })
})
