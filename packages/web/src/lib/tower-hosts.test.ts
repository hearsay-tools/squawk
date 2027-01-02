// @vitest-environment node
// real-clock: fixed record timestamps, no assertion about age.
import type { HostState } from '@open-mercato/cezar-api-client'
import { cardOpenPhaseSchema } from '@open-mercato/cezar-api-client/contract/cards'
import { RUN_STATUS } from '@open-mercato/cezar-api-client/contract/test-factories.testkit'
import { expect, it } from 'vitest'

import { projectFact, switchList } from '@/lib/project-switch-model'
import { stationData } from '@/lib/station-data'
import { arrivedDecision, stationsOf, towerScope } from '@/lib/station-model'
import { bundledNavigation } from '@/test/navigation.testkit'
import { workspaceNavItems } from '@/components/nav-items'
import { hostFact, stableTowerHosts, towerHosts, waitingTasks, withTowerHosts } from '@/lib/tower-hosts'
import { isCounted, towerList } from '@/routes/needs-you/tower-decisions'
import { makeHostProjectsEntry, makeHostRunEntry, makeHostRunsIndexState, makeHostRunSummary, makeHostsRunsIndexResponse, makeProject } from '@/test/multi-host.testkit'
import { switchNav, waits } from '@/test/project-switch.testkit'

const at = (hour: number) => `2026-12-31T${String(hour).padStart(2, '0')}:00:00.000Z`
const asks = (hour: number) => ({ status: RUN_STATUS.waiting, humanWaitSince: at(hour), replySince: at(hour) })
const card = (id: string, hour: number) => ({
  id, kind: 'merge_pr' as const, title: id, blocking: false, phase: cardOpenPhaseSchema.enum.open, authority: 'supervisor' as const, notify: 'while-open' as const,
  createdAt: at(hour), updatedAt: at(hour),
})
const acme = makeProject('acme', 'Acme')
const saved = (id: string, state: HostState = 'connected') => makeHostProjectsEntry(id, state, [acme])
/** The task `t` of the project `acme` is on every server. */
const row = (host: string, over: object) => makeHostRunEntry(host, 'acme', 't', over)
const keys = (list: readonly { key: string }[]) => list.map(({ key }) => (JSON.parse(key) as unknown[]))

const LOCAL = { ...makeHostRunSummary('t', asks(3)), projectId: 'acme' }
const HOSTS = [saved('build-box'), saved('lab'), saved('attic', 'unreachable'), saved('slow')]
const INDEX = makeHostsRunsIndexResponse({
  hosts: [makeHostRunsIndexState('build-box'), makeHostRunsIndexState('lab'), makeHostRunsIndexState('attic', { state: 'unreachable', stale: true }), makeHostRunsIndexState('slow', { stale: true })],
  runs: [
    row('attic', { ...asks(0), hasPendingPermission: true, permissionSince: at(0) }),
    row('slow', asks(1)),
    row('build-box', { ...asks(2), openCards: [card('pr', 5)] }),
    makeHostRunEntry('build-box', 'acme', 'works', { status: RUN_STATUS.running }),
    row('lab', { status: RUN_STATUS.running, hasPendingPermission: true, permissionSince: at(9) }),
  ],
})

it('puts the decisions of all hosts in one list: required first, the longest wait, one task together, then those of a host that is not connected', () => {
  const list = towerList([{ id: 'acme', name: 'Acme', runs: [LOCAL] }], towerHosts(HOSTS, INDEX))
  expect(list.map(({ host, row: { id }, projectName }) => [host?.label ?? 'this server', id, projectName])).toEqual([
    ['lab', 'permission', 'Acme'],
    ['slow', 'reply', 'Acme'],
    ['build-box', 'reply', 'Acme'], ['build-box', 'pr', 'Acme'],
    ['this server', 'reply', 'Acme'],
    ['attic', 'permission', 'Acme'],
  ])
  expect(new Set(list.map(({ key }) => key)).size).toBe(list.length)
  // A saved draft and the open row of this server keep their key.
  expect(keys(list)[4]).toEqual(['acme', 't', 'reply', at(3)])
})

it('has the same order without a saved host: a permission of project B is above an optional card of project A', () => {
  const a = { id: 'a', name: 'A', runs: [
    makeHostRunSummary('optional', { status: RUN_STATUS.running, openCards: [card('pr', 1)] }), makeHostRunSummary('late', asks(8)),
  ] }
  const b = { id: 'b', name: 'B', runs: [
    makeHostRunSummary('permission', { hasPendingPermission: true, permissionSince: at(9) }), makeHostRunSummary('early', { ...asks(2), openCards: [card('pr', 5)] }),
  ] }
  expect(towerList([a, b], []).map(({ projectId, group, row: { id } }) => [projectId, group.run.id, id])).toEqual([
    ['b', 'permission', 'permission'], ['b', 'early', 'reply'], ['b', 'early', 'pr'], ['a', 'late', 'reply'], ['a', 'optional', 'pr'],
  ])
})

it('counts one list: the heading and the bar its decisions, the project switch its distinct tasks', () => {
  const hosts = towerHosts(HOSTS, INDEX)
  const counted = towerList([{ id: 'acme', name: 'Acme', runs: [LOCAL] }], hosts).filter(isCounted)
  const data = withTowerHosts(stationData([LOCAL]), hosts)!
  const place = ([projectId, runId, rowId, , hostId]: unknown[]) => JSON.stringify([projectId, runId, rowId, ...(hostId ? [hostId] : [])])
  expect(data.decisions.map(({ key }) => key).sort()).toEqual(keys(counted).map(place).sort())
  expect(data.counts.needsYou).toBe(4)
  expect(data.counts.inMotion).toBe(1)

  // build-box has one task with two decisions. attic is offline and slow is not confirmed.
  const tasks = waitingTasks(data.decisions)
  expect([...tasks].sort()).toEqual([...new Set(counted.map(({ host, projectId, group }) => JSON.stringify([projectId, group.run.id, ...(host ? [host.id] : [])])))].sort())
  expect(tasks).toHaveLength(3)
  const nav = { ...switchNav({ projects: [acme], signals: { acme: waits(5) }, hosts: HOSTS }), towerTasks: tasks.length }
  const list = switchList(nav, { currentProjectId: null, activeHostId: null })
  expect(projectFact(list.allHosts!)).toBe('3 tasks need you')
  const [here, ...others] = list.hosts.map(({ allProjects }) => allProjects!)
  expect([projectFact(here!), here!.hostLabel]).toEqual(['1 task needs you', 'This server'])
  expect(others.map(({ hostLabel }) => hostLabel)).toEqual(['attic', 'build-box', 'lab', 'slow'])
  // No project of this server could be read, but the tasks of the other hosts are known.
  const unread = { ...switchNav({ projects: [acme], signals: {}, hosts: HOSTS }), unread: ['acme'] }
  const row = (towerTasks: number) => projectFact(switchList({ ...unread, towerTasks }, { currentProjectId: null, activeHostId: null }).allHosts!)
  expect([row(2), row(0)]).toEqual(['2 tasks need you', 'counts unknown'])
})

it('changes nothing without a saved host', () => {
  const data = stationData([LOCAL])
  expect(withTowerHosts(data, [])).toBe(data)
  expect(withTowerHosts(undefined, towerHosts(HOSTS, INDEX))).toBeUndefined()
  expect(towerHosts([], INDEX)).toEqual([])
})

it.each([
  ['has the rows of now', 'connected', undefined, { loaded: true, stale: false }, 'live', null],
  ['has rows from before', 'connected', undefined, { loaded: true, stale: true }, 'unconfirmed', 'not confirmed'],
  ['has no rows yet', 'connected', undefined, { loaded: false, stale: true }, 'loading', 'loading'],
  ['connects for the first time', 'connecting', undefined, { loaded: false, stale: true }, 'loading', 'loading'],
  ['tries again', 'connecting', 'unreachable', { loaded: false, stale: true }, 'away', 'connecting'],
  ['tries again, with rows', 'connecting', 'unreachable', { loaded: true, stale: true }, 'away', 'connecting'],
  ['is offline', 'unreachable', undefined, { loaded: true, stale: true }, 'away', 'offline'],
  ['is paused', 'paused', undefined, { loaded: true, stale: true }, 'away', 'paused'],
  ['has another version', 'version-mismatch', undefined, { loaded: false, stale: true }, 'away', 'version mismatch'],
] as const)('knows a host that %s', (_name, state, previousState, flags, phase, fact) => {
  const entry = { ...saved('lab', state), ...(previousState ? { previousState } : {}) }
  const [host] = towerHosts([entry], makeHostsRunsIndexResponse({ hosts: [makeHostRunsIndexState('lab', { state, ...flags })] }))
  expect([host!.phase, hostFact(host!)]).toEqual([phase, fact])
  expect(withTowerHosts(stationData([]), [host!])!.hosts).toEqual({ live: phase === 'live' ? ['lab'] : [], pending: phase === 'loading' || phase === 'unconfirmed' })
})

it('waits for a connected host while its tasks have not been read', () => {
  expect(towerHosts([saved('lab')], undefined)[0]).toMatchObject({ phase: 'loading', runs: [] })
})

it('keeps its answer while no decision and no host changes', () => {
  const read = stableTowerHosts(HOSTS)
  const first = read(INDEX)
  const working = { ...INDEX, runs: INDEX.runs.map((run) => run.id === 'works' ? { ...run, tokensUsed: 9 } : run) }
  expect(read(working)).toBe(first)
  expect(read({ ...INDEX, runs: INDEX.runs.slice(1) })).not.toBe(first)
})

it('does not announce the decisions that a host brings when it connects', () => {
  const before = { scope: towerScope(null), decisions: stationData([LOCAL]).decisions }
  const { decisions, hosts } = withTowerHosts(stationData([LOCAL]), towerHosts(HOSTS, INDEX))!
  expect(arrivedDecision(before, { scope: towerScope(null, hosts!.live), decisions })).toBeNull()
  expect(towerScope('acme', hosts!.live)).toBe('acme')
})

it('sums unread Hangar results from live hosts only and updates when they change', () => {
  const read = stableTowerHosts(HOSTS)
  const index = makeHostsRunsIndexResponse({
    hosts: [
      makeHostRunsIndexState('build-box'),
      makeHostRunsIndexState('lab'),
      makeHostRunsIndexState('attic', { state: 'unreachable', stale: true }),
      makeHostRunsIndexState('slow', { stale: true }),
    ],
    runs: [
      makeHostRunEntry('build-box', 'acme', 'done-1', { status: RUN_STATUS.done, finishedAt: at(4) }),
      makeHostRunEntry('build-box', 'acme', 'done-2', { status: RUN_STATUS.done, finishedAt: at(5) }),
      makeHostRunEntry('build-box', 'acme', 'done-read', { status: RUN_STATUS.done, finishedAt: at(6), seenAt: at(7) }),
      makeHostRunEntry('lab', 'acme', 'failed-1', { status: RUN_STATUS.failed, finishedAt: at(8) }),
      makeHostRunEntry('attic', 'acme', 'offline-done', { status: RUN_STATUS.done, finishedAt: at(9) }),
      makeHostRunEntry('slow', 'acme', 'stale-failed', { status: RUN_STATUS.failed, finishedAt: at(10) }),
    ],
  })
  const first = read(index)
  const combined = withTowerHosts(stationData([]), first)!
  expect(combined.counts.finishedUnread).toBe(2)
  expect(combined.counts.failedUnread).toBe(1)

  // Hangar station shows the red failed count while a live host has an unread failure,
  // and switches to the green finished count once that failure is read.
  const items = workspaceNavItems(bundledNavigation())
  expect(stationsOf({ items, counts: combined.counts, decisions: combined.decisions, now: 0 }).find(({ id }) => id === 'finished')?.count).toEqual({
    value: 1, tone: 'red', words: '1 failed result unread',
  })

  const afterRead = read({
    ...index,
    runs: index.runs.map((run) => run.id === 'failed-1' ? { ...run, seenAt: at(9) } : run),
  })
  expect(afterRead).not.toBe(first)
  const next = withTowerHosts(stationData([]), afterRead)!
  expect(next.counts.failedUnread).toBe(0)
  expect(next.counts.finishedUnread).toBe(2)
  expect(stationsOf({ items, counts: next.counts, decisions: next.decisions, now: 0 }).find(({ id }) => id === 'finished')?.count).toEqual({
    value: 2, tone: 'green', words: '2 finished results unread',
  })
})
