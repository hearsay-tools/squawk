// @vitest-environment node
import { describe, expect, it } from 'vitest'
import type { HostState } from '@open-mercato/cezar-api-client'

import { allProjectsKnown, barHost, filterSwitchList, placeVisibleOrder, projectAside, projectFact, switchList, type SwitchList } from '@/lib/project-switch-model'
import { makeHostProjectsEntry, makeProject } from '@/test/multi-host.testkit'
import { failed, signalOf, switchNav, waits } from '@/test/project-switch.testkit'

const ROOT = { currentProjectId: null, activeHostId: null }
const [A, B, C] = [makeProject('a', 'A'), makeProject('b', 'B'), makeProject('c', 'C')]
const DAY = 24 * 60
const needYou = (list: SwitchList) => list.needYou.map((row) => row.project.name)
const results = (list: SwitchList) => list.results.map((row) => row.project.name)
const listed = (list: SwitchList) => list.hosts.map((host) => [host.label, ...host.projects.map((row) => row.project.name)])

describe('projects that the server could not read', () => {
  const nav = { ...switchNav({ projects: [A, B, C], signals: { b: waits(5) } }), unread: ['a'] }

  it('are unknown, where a project without a task is idle', () => {
    const list = switchList(nav, ROOT)
    expect(list.hosts[0]?.projects.map((row) => [row.project.name, projectFact(row)])).toEqual([['A', 'counts unknown'], ['B', '1 task needs you'], ['C', 'idle']])
  })

  it.each([
    { when: 'the index has not answered', nav: switchNav({ projects: [A, B], signals: null }), known: false },
    { when: 'only the list of the open project was read', nav: { ...nav, unread: ['b', 'c'] }, known: false },
    { when: 'the index has one gap', nav: { ...nav, unread: ['b'] }, known: true },
    { when: 'the open project is the only one', nav: { ...switchNav({ projects: [A], signals: { a: waits(1) } }), unread: [] }, known: true },
  ])('make the counts of All projects known: $known, when $when', ({ nav: data, known }) => {
    expect(allProjectsKnown(data, 'a')).toBe(known)
  })
})

describe('finished tasks with an open worker', () => {
  const nav = {
    ...switchNav({
      projects: [A, B], signals: { a: signalOf({ inMotion: 1 }) },
      hosts: [makeHostProjectsEntry('h1', 'connected', [A], 'Lab')], remote: { h1: { a: signalOf({ inMotion: 1 }) } },
    }),
    workerParents: new Map([['a', 1], ['b', 2]]),
  }

  it('work in the rows of this server and in its All projects, never in the rows of another host', () => {
    const [local, lab] = switchList(nav, ROOT).hosts
    expect(local?.projects.map(({ signal }) => signal?.inMotion)).toEqual([2, 2])
    expect(local?.allProjects?.signal?.inMotion).toBe(4)
    expect([lab?.projects[0]?.signal?.inMotion, lab?.allProjects?.signal?.inMotion]).toEqual([1, 1])
  })

  it('are unknown, never idle, where the server could not tell, and hide no attention', () => {
    const facts = (signals: Record<string, ReturnType<typeof signalOf>>, workerParents = new Map<string, number | null>([['a', null]])) => {
      const [host] = switchList({ ...switchNav({ projects: [A, B], signals }), workerParents }, ROOT).hosts
      return [...host!.projects, host!.allProjects!].map(projectFact)
    }
    expect(facts({})).toEqual(['counts unknown', 'idle', 'counts unknown'])
    expect(facts({ a: signalOf({ inMotion: 1 }) })).toEqual(['counts unknown', 'idle', '1 working'])
    expect(facts({ a: waits(5) })).toEqual(['1 task needs you', 'idle', '1 task needs you'])
    expect(facts({ a: signalOf({ finishedUnread: 1 }) })[0]).toBe('1 finished result unread')
    // An older server says nothing of any project.
    expect(facts({}, new Map())).toEqual(['idle', 'idle', 'idle'])
  })

  it('do not ask for the user', () => {
    expect(needYou(switchList(nav, ROOT))).toEqual([])
  })
})

describe('the Need you group', () => {
  it('lists the longest wait first, and no project with only an unread result', () => {
    expect(needYou(switchList(switchNav({ projects: [A, B, C], signals: { a: waits(5), b: waits(20), c: failed(DAY) } }), ROOT))).toEqual(['B', 'A'])
  })

  it('lists a wait with no known start last', () => {
    expect(needYou(switchList(switchNav({ projects: [A, B], signals: { a: signalOf({ needsYou: 1 }), b: waits(1) } }), ROOT))).toEqual(['B', 'A'])
  })

  it('ranks the projects of every host together and names the host of each, which still lists them', () => {
    const list = switchList(switchNav({
      projects: [A, B], signals: { a: waits(5) }, hosts: [makeHostProjectsEntry('h1', 'connected', [C, B], 'Lab')], remote: { h1: { c: waits(9) } },
    }), ROOT)
    expect(list.needYou.map((row) => [row.project.name, row.hostLabel])).toEqual([['C', 'Lab'], ['A', 'This server']])
    expect(listed(list)).toEqual([['This server', 'A', 'B'], ['Lab', 'C', 'B']])
  })

  it('never has the open project, which stays in its place under its host', () => {
    const list = switchList(switchNav({ projects: [A, B], signals: { a: waits(5), b: waits(1) } }), { ...ROOT, currentProjectId: 'a' })
    expect(needYou(list)).toEqual(['B'])
    expect(list.hosts[0]?.projects).toMatchObject([{ project: A, current: true }, { project: B, current: false }])
  })

  it('is empty while the counts load', () => {
    const list = switchList(switchNav({ projects: [A], signals: null }), ROOT)
    expect([needYou(list), list.hosts[0]?.projects.map(projectFact)]).toEqual([[], ['counts unknown']])
  })
})

describe('the Unread results group', () => {
  it('lists the oldest failure first, a failure without a time next, then the finished results', () => {
    const D = makeProject('d', 'D')
    const signals = { a: signalOf({ finishedUnread: 1 }), b: signalOf({ failedUnread: 1 }), c: failed(DAY), d: failed(2 * DAY) }
    expect(results(switchList(switchNav({ projects: [A, B, C, D], signals }), ROOT))).toEqual(['D', 'C', 'B', 'A'])
  })

  it('shares a project with the Need you group, and each row has only the counts of its group', () => {
    const both = signalOf({ ...waits(5), failedUnread: 1, finishedUnread: 2, inMotion: 4 })
    const list = switchList(switchNav({ projects: [A], signals: { a: both } }), ROOT)
    expect([...list.needYou, ...list.results].map((row) => [projectFact(row), projectAside(row)])).toEqual([['1 task needs you', null], ['1 failed, 2 finished results unread', null]])
    expect(list.hosts[0]?.projects.map((row) => [projectFact(row), projectAside(row)])).toEqual([['1 task needs you', '1 failed, 2 finished results unread']])
  })

  it('never has the open project or a project with unknown counts', () => {
    const nav = { ...switchNav({ projects: [A, B, C], signals: { a: failed(1), b: failed(1), c: failed(1) } }), unread: ['b'] }
    expect(results(switchList(nav, { ...ROOT, currentProjectId: 'a' }))).toEqual(['C'])
  })
})

describe('the host groups', () => {
  it('keeps the projects of an offline host, with unknown counts', () => {
    const list = switchList(switchNav({
      projects: [A], hosts: [makeHostProjectsEntry('h1', 'unreachable', [B, C], 'Lab')], remote: { h1: { b: waits(9) } },
    }), ROOT)
    expect(needYou(list)).toEqual([])
    expect(list.hosts[1]).toMatchObject({ label: 'Lab', state: 'unreachable', note: null })
    expect(list.hosts[1]?.projects.map((row) => [row.project.name, projectFact(row)])).toEqual([['B', 'counts unknown'], ['C', 'counts unknown']])
  })

  it('has This server first, then the saved hosts by name', () => {
    const hosts = [makeHostProjectsEntry('h1', 'connected', [], 'Zeta'), makeHostProjectsEntry('h2', 'connected', [], 'alpha')]
    expect(listed(switchList(switchNav({ projects: [B, A], hosts }), ROOT))).toEqual([['This server', 'B', 'A'], ['alpha'], ['Zeta']])
  })

  it('takes the projects of an open saved host from the registry, and links those of This server away', () => {
    const list = switchList(switchNav({ projects: [B], local: [A], hosts: [makeHostProjectsEntry('h1', 'connected', [C], 'Lab')] }), { currentProjectId: 'b', activeHostId: 'h1' })
    expect(list.hosts.map((host) => [host.label, host.open, ...host.projects.map((row) => [row.project.name, row.open])])).toEqual([
      ['This server', false, ['A', false]], ['Lab', true, ['B', true]],
    ])
  })

  it('gives each server its own All projects, and none to a closed server without projects', () => {
    const hosts = [makeHostProjectsEntry('h1', 'connected', [C, B], 'Lab'), makeHostProjectsEntry('h2', 'unreachable', null, 'Void')]
    const list = switchList(switchNav({ projects: [A], signals: { a: waits(5) }, hosts, remote: { h1: { b: signalOf({ inMotion: 1 }), c: signalOf({ inMotion: 2 }) } } }), ROOT)
    expect(list.hosts.map(({ allProjects }) => allProjects && [allProjects.hostLabel, allProjects.open, allProjects.current, projectFact(allProjects)])).toEqual([
      ['This server', true, false, '1 task needs you'], ['Lab', false, false, '3 working'], null,
    ])
  })

  it('keeps the combined workspace outside host groups and marks exactly one scope', () => {
    const hosts = [makeHostProjectsEntry('h1', 'connected', [B], 'Lab')]
    const nav = switchNav({ projects: [A], signals: { a: waits(3) }, hosts, remote: { h1: { b: waits(2, 2) } } })
    const combined = switchList(nav, ROOT)
    expect(combined.allHosts).toMatchObject({ current: true, signal: { needsYou: 3 } })
    const local = switchList(nav, { ...ROOT, local: true })
    expect(local.allHosts?.current).toBe(false)
    expect(local.hosts[0]?.allProjects).toMatchObject({ current: true, signal: { needsYou: 1 } })
    expect(switchList(switchNav({ projects: [], hosts }), ROOT).hosts.map(host => host.id)).toEqual(['h1'])
    expect(switchList(switchNav({ projects: [A] }), ROOT).allHosts).toBeNull()
  })

  it('still lists the open host when it is not a saved host', () => {
    expect(listed(switchList(switchNav({ projects: [B], hosts: [], local: [A] }), { currentProjectId: 'b', activeHostId: 'gone' }))).toEqual([['This server', 'A'], ['gone', 'B']])
  })

  it.each([
    { name: 'connected without projects', host: makeHostProjectsEntry('h1', 'connected', []), remote: {}, note: 'No projects' },
    { name: 'connected without an answer', host: makeHostProjectsEntry('h1', 'connected', null), remote: {}, note: 'Could not load projects' },
    { name: 'connected without an answer, and none when it was last read', host: { ...makeHostProjectsEntry('h1', 'connected', []), projectsSaved: true as const }, remote: {}, note: 'Could not load projects' },
    { name: 'offline and never seen', host: makeHostProjectsEntry('h1', 'unreachable', null), remote: {}, note: null },
  ])('says why a host lists no project: $name', ({ host, remote, note }) => {
    expect(switchList(switchNav({ projects: [A], hosts: [host], remote }), ROOT).hosts[1]?.note).toBe(note)
  })
})

it.each([
  { signal: waits(1), fact: '1 task needs you' },
  { signal: signalOf({ needsYou: 2, failedUnread: 1 }), fact: '2 tasks need you' },
  { signal: failed(1, 2), fact: '2 failed results unread' },
  { signal: signalOf({ inMotion: 3, finishedUnread: 1 }), fact: '3 working' },
  { signal: signalOf({ finishedUnread: 1 }), fact: '1 finished result unread' },
  { signal: undefined, fact: 'idle' },
])('names the unit of the state: $fact', ({ signal, fact }) => {
  expect(projectFact({ signal, known: true })).toBe(fact)
})

describe('the filter', () => {
  const list = switchList(switchNav({
    projects: [makeProject('a', 'parcel-pilot'), makeProject('b', 'web')], signals: { a: waits(5) }, hosts: [makeHostProjectsEntry('h1', 'connected', [makeProject('c', 'parcel-api')], 'Lab')],
  }), ROOT)

  it('matches words of the project and host names, in every part', () => {
    const found = filterSwitchList(list, ' PARCEL ')
    expect([needYou(found), listed(found)]).toEqual([['parcel-pilot'], [['This server', 'parcel-pilot'], ['Lab', 'parcel-api']]])
    expect(listed(filterSwitchList(list, 'lab parcel'))).toEqual([['Lab', 'parcel-api']])
  })

  it('finds the All projects of every server, and of one by its name', () => {
    const all = (query: string) => filterSwitchList(list, query).hosts.map((host) => host.allProjects?.hostLabel)
    expect([all('all projects'), all('all lab'), all('parcel')]).toEqual([['This server', 'Lab'], ['Lab'], [undefined, undefined]])
  })

  it('keeps everything for no words and nothing for no match', () => {
    expect(filterSwitchList(list, ' ')).toEqual(list)
    expect(filterSwitchList(list, 'zzz')).toEqual({ allHosts: null, needYou: [], results: [], hosts: [] })
  })
})

it('puts the reordered visible projects in their own places of the whole order', () => {
  expect(placeVisibleOrder(['a', 'hidden', 'b', 'c'], ['c', 'a', 'b'])).toEqual(['c', 'hidden', 'a', 'b'])
  expect(placeVisibleOrder(['a', 'b'], ['b', 'gone', 'a'])).toEqual(['b', 'a'])
})

describe('the host the bar names', () => {
  it.each<{ state: HostState; health: 'offline' | 'degraded' | undefined }>([
    { state: 'connected', health: undefined }, { state: 'connecting', health: undefined }, { state: 'paused', health: undefined },
    { state: 'unreachable', health: 'offline' }, { state: 'needs-node', health: 'offline' }, { state: 'not-hosted', health: 'offline' },
    { state: 'identity-changed', health: 'offline' }, { state: 'cannot-persist', health: 'offline' },
    { state: 'version-mismatch', health: 'degraded' }, { state: 'several-servers', health: 'degraded' },
  ])('says $health for $state', ({ state, health }) => {
    expect(barHost([{ id: 'h1', label: 'Lab', state }])?.health).toBe(health)
  })

  it.each([
    { previousState: undefined, health: undefined },
    { previousState: 'unreachable' as const, health: 'offline' },
    { previousState: 'version-mismatch' as const, health: 'degraded' },
    { previousState: 'paused' as const, health: undefined },
  ])('keeps the previous host health while connecting from $previousState', ({ previousState, health }) => {
    expect(barHost([{ id: 'h1', label: 'Lab', state: 'connecting', previousState }])?.health).toBe(health)
  })

  it('is an offline host before a degraded one, then the first by name', () => {
    const hosts = [
      { id: 'h1', label: 'Alpha', state: 'version-mismatch' }, { id: 'h2', label: 'Zeta', state: 'unreachable' }, { id: 'h3', label: 'Beta', state: 'needs-node' },
    ] as const
    expect(barHost(hosts)).toEqual({ id: 'h3', name: 'Beta', health: 'offline' })
    expect(barHost([hosts[0]])).toEqual({ id: 'h1', name: 'Alpha', health: 'degraded' })
    expect(barHost([])).toBeNull()
  })
})
