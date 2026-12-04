import { afterEach, describe, expect, it } from 'vitest'

import type { MobileProjectNav } from '@/components/mobile-projects'
import { initHostContext, resetHostContextForTests } from '@/lib/host-context'
import type { ProjectSignal } from '@/lib/project-signal'
import { scopedSignal, tasksTabScope, type SignalScope } from '@/lib/signal-scope'
import { makeHostProjectsEntry, makeProject } from '@/test/multi-host.testkit'

afterEach(() => { resetHostContextForTests() })

const needs = (needsYou: number): ProjectSignal => ({ needsYou, failedUnread: 0, inMotion: 0, finishedUnread: 0 })

/** The open server holds api (2) and web (1). The drawer also lists This server's cezar (3,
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
    { scope: { kind: 'project', projectId: 'api' }, root: 2, host: 2, why: 'a rail mark, a drawer row, Tasks on a project route' },
    { scope: { kind: 'project', projectId: 'idle' }, root: null, host: null, why: 'a project with no signal shows nothing' },
    { scope: { kind: 'server' }, root: 3, host: 3, why: 'Tasks on a global route: what /tasks lists, one server only' },
    { scope: { kind: 'drawer', except: null }, root: 3 + 5 + 2, host: 3 + 3 + 2, why: 'the menu button on a global route' },
    { scope: { kind: 'drawer', except: 'api' }, root: 1 + 5 + 2, host: 1 + 3 + 2, why: 'the menu button on api' },
  ]
  for (const prefix of ['root', 'host'] as const) {
    it.each(cases)(`${prefix}: $scope.kind $why`, ({ scope, root, host }) => {
      if (prefix === 'host') initHostContext({ pathname: '/h/alpha/tools' })
      expect(scopedSignal(nav(), scope)?.needsYou ?? null).toBe(prefix === 'root' ? root : host)
    })
  }

  it('is unknown, not zero, until the runs index has loaded, in every scope', () => {
    for (const { scope } of cases) {
      expect(scopedSignal({ ...nav(), signals: null }, scope)).toBeNull()
      expect(scopedSignal(null, scope)).toBeNull()
    }
  })

  it('gives the Tasks tab its project on a project route and the server on a global route', () => {
    expect(tasksTabScope('api', false)).toEqual({ kind: 'project', projectId: 'api' })
    expect(tasksTabScope(null, true)).toEqual({ kind: 'server' })
    expect(tasksTabScope(null, false)).toBeNull()
  })
})
