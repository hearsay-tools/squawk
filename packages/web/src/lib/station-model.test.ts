// @vitest-environment node
import { afterEach, describe, expect, it } from 'vitest'

import type { CockpitNavigationItem, RunSummary } from '@open-mercato/cezar-api-client'
import { setApiBaseUrl } from '@open-mercato/cezar-api-client/utils/project-scope'
import { runSummarySchema } from '@open-mercato/cezar-api-client/contract/runs'
import { RUN_STATUS } from '@open-mercato/cezar-api-client/contract/test-factories.testkit'
import type { MobileProjectNav } from '@/components/mobile-projects'
import { visibleNavItems, workspaceNavItems } from '@/components/nav-items'
import { resetHostContextForTests } from '@/lib/host-context'
import { needsYouDecisionCount } from '@/lib/needs-you-model'
import { projectSignal, type ProjectSignal } from '@/lib/project-signal'
import {
  arrivedDecision, barPlace, dropsThatFit, edgeLineShows, elsewhereSignal, elsewhereWords, isStation, isTowerPage, newestDecision,
  oldestDecisionSince, stationOfPathname, stationOfTask, stationPathIn, stationsOf, towerDecisions, type BarDrop, type StationInput, type TowerDecision,
} from '@/lib/station-model'
import { makeHostProjectsEntry, makeHostRunSummary, makeProject } from '@/test/multi-host.testkit'

afterEach(() => { resetHostContextForTests() })

const NOW = Date.UTC(2026, 11, 25, 12)
const ago = (minutes: number) => new Date(NOW - minutes * 60_000).toISOString()
const run = (id: string, over: Partial<RunSummary> = {}) => makeHostRunSummary(id, { status: RUN_STATUS.running, ...over })
const worker = (id: string, parentRunId: string) => runSummarySchema.parse({ ...run(id), delegation: { role: 'worker', parentRunId, rootRunId: parentRunId } })
const PARENT = '00000000-0000-4000-8000-000000000001'
const decision = (key: string, minutes: number, askedMinutes = minutes): TowerDecision =>
  ({ key, task: key, title: key, kind: 'Question', since: ago(minutes), askedAt: ago(askedMinutes) })

/** A plugin that asks for a phone tab, for every scope and both kinds of target. */
const pluginItem = (over: Partial<CockpitNavigationItem> = {}): CockpitNavigationItem =>
  ({ id: 'reports', scope: 'project', label: 'Reports', icon: 'file-text', order: 5, mobile: 'tab', target: { kind: 'page', path: '/reports' }, ...over })

function stations(over: Partial<StationInput> = {}) {
  return stationsOf({ items: visibleNavItems({ forge: true }), counts: undefined, decisions: undefined, now: NOW, ...over })
}
const count = (id: string, over: Partial<StationInput>) => stations(over).find((station) => station.id === id)?.count

it('says unknown on each station that counts tasks when they could not be read', () => {
  const unknown = { value: '?', words: 'count unknown' }
  expect(stations({ unread: true }).map((station) => station.count)).toEqual([unknown, unknown, unknown, null])
})

describe('which items are stations', () => {
  it('draws Tower, In flight, Hangar and Intake in that order', () => {
    expect(stations().map(({ id, name, plain }) => [id, name, plain])).toEqual([
      ['needs-you', 'Tower', 'Needs you'], ['working', 'In flight', 'Working'], ['finished', 'Hangar', 'Finished'], ['github', 'Intake', 'GitHub'],
    ])
  })

  it('draws three stations without a forge, and on All projects', () => {
    const three = ['needs-you', 'working', 'finished']
    expect(stations({ items: visibleNavItems({ forge: false }) }).map(({ id }) => id)).toEqual(three)
    expect(stations({ items: workspaceNavItems(undefined) }).map(({ id }) => id)).toEqual(three)
  })

  it.each([
    pluginItem(),
    pluginItem({ id: 'working', target: { kind: 'page', path: '/my-work' } }),
    pluginItem({ id: 'github', target: { kind: 'route', path: '/api/v1/github' } }),
  ])('never makes a station of a plugin item with a phone tab: $id at $target.path', (item) => {
    const items = visibleNavItems({ forge: false, navigation: [item] })
    expect(items.filter(isStation).map(({ id, to }) => [id, to])).toEqual([['needs-you', '/needs-you'], ['working', '/working'], ['finished', '/finished']])
    expect(stations({ items }).map(({ to }) => to)).toEqual(['/needs-you', '/working', '/finished'])
  })
})

describe('station counts', () => {
  const counts = (over: Partial<ProjectSignal>) => ({ counts: { needsYou: 0, inMotion: 0, failedUnread: 0, finishedUnread: 0, ...over } })

  it('shows the decisions and the age of the longest wait on Tower', () => {
    expect(count('needs-you', { decisions: [decision('b', 2), decision('a', 14), decision('c', 6)] })).toEqual({
      value: 3, tone: 'amber', age: '14m', words: '3 decisions wait, the oldest for 14 minutes',
    })
  })

  it.each([
    [0, '1 decision waits, for less than a minute'], [1, '1 decision waits, for 1 minute'],
    [125, '1 decision waits, for 2 hours'], [1440, '1 decision waits, for 1 day'],
  ])('says a wait of %i minutes in words', (minutes, words) => {
    expect(count('needs-you', { decisions: [decision('a', minutes)] })?.words).toBe(words)
  })

  it('counts a decision with no readable time and gives no age', () => {
    expect(count('needs-you', { decisions: [{ ...decision('a', 1), since: '' }] })).toEqual({ value: 1, tone: 'amber', words: '1 decision waits' })
  })

  it('shows running and holding tasks as a plain number on In flight', () => {
    expect(count('working', counts({ inMotion: 9 }))).toEqual({ value: 9, words: '9 running or holding tasks' })
  })

  it.each([
    [1, 3, { value: 1, tone: 'red', words: '1 failed result unread' }],
    [0, 3, { value: 3, tone: 'green', words: '3 finished results unread' }],
    [2, 0, { value: 2, tone: 'red', words: '2 failed results unread' }],
  ])('shows one fact on Hangar for %i failed and %i finished unread results', (failedUnread, finishedUnread, expected) => {
    expect(count('finished', counts({ failedUnread, finishedUnread }))).toEqual(expected)
  })

  it('never shows a count on Intake, and none at zero or before the counts load', () => {
    expect(count('github', { ...counts({ needsYou: 4, inMotion: 4, failedUnread: 4, finishedUnread: 4 }), decisions: [decision('a', 1)] })).toBeNull()
    expect(stations({ ...counts({}), decisions: [] }).map((station) => station.count)).toEqual([null, null, null, null])
    expect(stations().map((station) => station.count)).toEqual([null, null, null, null])
  })
})

const asks = (id: string, since: string, over: Partial<RunSummary> = {}) =>
  run(id, { status: RUN_STATUS.waiting, hasHumanQuestion: true, humanWaitSince: since, ...over })
const card = (id: string, createdAt: string) =>
  // oxlint-disable-next-line cez/test-enum-literal -- the phase of a decision card, not of a wait
  ({ id, kind: 'merge_pr', title: 'Merge', blocking: false, authority: 'operator', phase: 'open', notify: 'while-open', createdAt } as const)

describe('the decisions of Tower', () => {
  it('are the rows the Needs you count counts: two for a task with two decisions', () => {
    const runs = [asks('one', ago(20), { openCards: [card('pr', ago(3))] }), run('busy'), run('broken', { status: RUN_STATUS.failed })]
    const decisions = towerDecisions(runs)
    expect(decisions).toHaveLength(2)
    expect(decisions).toHaveLength(needsYouDecisionCount(runs))
    expect(decisions.map(({ kind, title }) => [kind, title])).toEqual(expect.arrayContaining([['Question', runs[0]!.title], ['Merge PR', runs[0]!.title]]))
  })

  it('give the longest wait and the decision asked last', () => {
    const decisions = towerDecisions([asks('one', ago(20), { openCards: [card('pr', ago(3))] }), asks('two', ago(8))])
    expect(oldestDecisionSince(decisions)).toBe(ago(20))
    expect(newestDecision(decisions)).toMatchObject({ kind: 'Merge PR', askedAt: ago(3) })
    expect([oldestDecisionSince([]), newestDecision([])]).toEqual([undefined, undefined])
  })

  it('keep tasks of two projects with one id apart', () => {
    const keys = towerDecisions([{ ...asks('same', ago(1)), projectId: 'a' }, { ...asks('same', ago(1)), projectId: 'b' }]).map(({ key }) => key)
    expect(new Set(keys).size).toBe(2)
  })
})

describe('where the user is', () => {
  const navigation = [pluginItem()]
  const project = visibleNavItems({ forge: true, navigation })
  const workspace = workspaceNavItems(navigation)

  it.each([
    ['/p/x/needs-you', 'needs-you'], ['/p/x/working', 'working'], ['/p/x/finished', 'finished'],
    ['/p/x/github', 'github'], ['/p/x/github/prs/7/changes', 'github'],
    ['/p/x/git/commits', 'ground'], ['/p/x/settings/skills', 'ground'], ['/p/x/reports', 'ground'], ['/p/x/new', null],
  ])('%s is %s', (pathname, place) => {
    expect(barPlace(pathname, project, 'working')).toBe(place)
  })

  it('reads the workspace pages, and no station for a page whose feature is absent', () => {
    expect(['/needs-you', '/tools', '/settings/global/appearance'].map((path) => barPlace(path, workspace, null))).toEqual(['needs-you', 'ground', 'ground'])
    expect(barPlace('/p/x/github', visibleNavItems({ forge: false }), null)).toBeNull()
  })

  it.each([
    ['asks a question', run('t', { status: RUN_STATUS.waiting, hasHumanQuestion: true }), 'needs-you'],
    ['waits for a review', run('t', { status: RUN_STATUS.review }), 'needs-you'],
    ['runs', run('t'), 'working'],
    ['is queued', run('t', { status: RUN_STATUS.queued }), 'working'],
    ['is done', run('t', { status: RUN_STATUS.done }), 'finished'],
    ['failed', run('t', { status: RUN_STATUS.failed }), 'finished'],
    ['is archived', run('t', { status: RUN_STATUS.review, archived: true }), 'finished'],
  ] as const)('puts a thread that %s on the station of its state', (_, task, station) => {
    expect(barPlace('/p/x/tasks/t/changes', project, stationOfTask(task, [task]))).toBe(station)
  })

  it('puts a finished task with a live worker In flight, where it is counted', () => {
    const parent = run(PARENT, { status: RUN_STATUS.done })
    expect(stationOfTask(parent, [parent])).toBe('finished')
    expect(stationOfTask(parent, [parent, worker('w', PARENT)])).toBe('working')
  })

  it('marks nothing on a thread whose task has not loaded', () => {
    expect(barPlace('/p/x/tasks/t', project, null)).toBeNull()
  })
})

describe('the elsewhere chip', () => {
  const signal = (over: Partial<ProjectSignal> = {}): ProjectSignal => ({ needsYou: 0, failedUnread: 0, inMotion: 5, finishedUnread: 0, ...over })
  const nav = (projects: Record<string, ProjectSignal>, hosts: Record<string, ProjectSignal> = {}): MobileProjectNav => ({
    projects: Object.keys(projects).map((id) => makeProject(id)),
    signals: new Map(Object.entries(projects)),
    hostsData: {
      localProjects: [],
      hosts: Object.keys(hosts).map((id) => makeHostProjectsEntry(id, 'connected', [makeProject('app')])),
      hostSignals: { knownHosts: new Set(Object.keys(hosts)), byHost: new Map(Object.entries(hosts).map(([id, value]) => [id, new Map([['app', value]])])) },
    },
  })

  it('counts the tasks and the unread results of every other project and host', () => {
    const data = nav({ here: signal({ needsYou: 7, failedUnread: 7 }), there: signal({ needsYou: 1, finishedUnread: 3 }) }, { alpha: signal({ needsYou: 1, failedUnread: 1, finishedUnread: 1 }) })
    expect(elsewhereSignal(data, 'here')).toEqual({ needsYou: 2, failedUnread: 1, finishedUnread: 4 })
  })

  it('counts a task with two decisions once', () => {
    const runs = [asks('one', ago(20), { openCards: [card('pr', ago(3))] })]
    expect(needsYouDecisionCount(runs)).toBe(2)
    expect(elsewhereSignal(nav({ here: signal(), there: projectSignal(runs) }), 'here')).toEqual({ needsYou: 1, failedUnread: 0, finishedUnread: 0 })
  })

  it('is absent when nothing elsewhere needs the user, and while activity is unknown', () => {
    expect(elsewhereSignal(nav({ here: signal({ needsYou: 3 }), there: signal() }), 'here')).toBeNull()
    expect(elsewhereSignal({ ...nav({}), signals: null }, 'here')).toBeNull()
    expect(elsewhereSignal(undefined, null)).toBeNull()
  })

  it('has only the unread results of the other hosts on All projects, where Tower counts their decisions', () => {
    const here = { here: signal({ needsYou: 3, finishedUnread: 4 }) }
    expect(elsewhereSignal(nav(here, { alpha: signal({ needsYou: 2, failedUnread: 1, finishedUnread: 1 }) }), null)).toEqual({ needsYou: 0, failedUnread: 1, finishedUnread: 1 })
    expect(elsewhereSignal(nav(here, { alpha: signal({ needsYou: 2 }) }), null)).toBeNull()
  })

  it('still counts the decisions of the other servers on All projects of a remote host, which lists only its own', () => {
    setApiBaseUrl('/api/v1/hosts/beta')
    try {
      expect(elsewhereSignal(nav({ here: signal({ needsYou: 3 }) }, { alpha: signal({ needsYou: 2 }) }), null)).toEqual({ needsYou: 2, failedUnread: 0, finishedUnread: 0 })
    } finally {
      setApiBaseUrl('')
    }
  })

  it.each([
    [{ needsYou: 2, failedUnread: 0, finishedUnread: 0 }, 'in other projects', '2 tasks in other projects need you'],
    [{ needsYou: 1, failedUnread: 2, finishedUnread: 0 }, 'on other hosts', '1 task on other hosts needs you, 2 failed results unread on other hosts'],
    [{ needsYou: 0, failedUnread: 1, finishedUnread: 1 }, 'in other projects', '1 failed, 1 finished results unread in other projects'],
    [{ needsYou: 0, failedUnread: 0, finishedUnread: 1 }, 'in other projects', '1 finished result unread in other projects'],
  ] as const)('names its unit in words', (value, where, words) => {
    expect(elsewhereWords(value, where)).toBe(words)
  })
})

describe('the edge line', () => {
  it('shows on every page except Tower while a decision waits', () => {
    const shows = (decisions: Parameters<typeof edgeLineShows>[1]) => [false, true].map((onTower) => edgeLineShows(onTower, decisions))
    expect([shows([decision('a', 1)]), shows([]), shows(undefined)]).toEqual([[true, false], [false, false], [false, false]])
  })

  it('takes the Needs you page alone for Tower, not a thread or its Needs you page', () => {
    const items = visibleNavItems({ forge: true })
    const paths = ['/p/x/needs-you', '/needs-you', '/p/x/tasks/t', '/p/x/tasks/t/needs-you', '/p/x/working', '/tools']
    expect(paths.filter((path) => isTowerPage(path, items))).toEqual(['/p/x/needs-you', '/needs-you'])
  })
})

describe('an arrival', () => {
  const [a, b, c] = [decision('a', 9), decision('b', 5), decision('c', 1)]
  const at = (decisions: TowerDecision[] | undefined, scope: string | null = 'x') => ({ scope, decisions })

  it.each([
    ['one more', at([a]), at([a, b]), b],
    ['two more in one update: the newest', at([a]), at([c, a, b]), c],
    ['one answered and two more', at([a]), at([b, c]), c],
    ['the first load', null, at([a]), null],
    ['the first counts after an empty page', at(undefined), at([a]), null],
    ['another project', at([a]), at([a, b], 'y'), null],
    ['from a project to All projects', at([a]), at([a, b], null), null],
    ['a fall', at([a, b]), at([a]), null],
    ['one answered and one more: the count did not rise', at([a]), at([b]), null],
  ])('%s', (_, previous, next, expected) => {
    expect(arrivedDecision(previous, next)).toBe(expected)
  })
})

describe('the drop order', () => {
  /** A bar as widths: a fixed base, and what each part saves when the bar gives it up. */
  const SAVES: Record<BarDrop, number> = { search: 118, detail: 110, ground: 70, 'new-task': 72, host: 90 }
  const at = (width: number) => dropsThatFit((drops) => 1100 - drops.reduce((sum, drop) => sum + SAVES[drop], 0) <= width)

  it.each([[1100, 0], [1099, 1], [981, 2], [871, 3], [801, 4], [729, 5], [100, 5]])('at %i gives up the first %i parts', (width, dropped) => {
    expect(at(width)).toEqual(['search', 'detail', 'ground', 'new-task', 'host'].slice(0, dropped))
  })

  it('stops measuring the bar as soon as it fits', () => {
    const measured: BarDrop[][] = []
    const drops = dropsThatFit((parts) => {
      measured.push([...parts])
      return parts.includes('detail')
    })
    expect(drops).toEqual(['search', 'detail'])
    expect(measured).toEqual([[], ['search'], ['search', 'detail']])
  })
})

describe('the station that a project switch keeps', () => {
  it.each([
    ['/needs-you', 'needs-you'],
    ['/working', 'working'],
    ['/p/x/working', 'working'],
    ['/p/x/working/', 'working'],
    ['/p/x/Finished', 'finished'],
    ['/p/x/github', 'github'],
    ['/p/x/github/prs', 'github'],
    ['/p/x/github/issues/4', 'github'],
    ['/p/x/tasks/working', null],
    ['/p/working/skills', null],
    ['/p/x/new', null],
    ['/p/x/settings', null],
    ['/p/x/working-hours', null],
    ['/p/x/working/hours', null],
    ['/', null],
  ])('reads %s as %s', (pathname, station) => {
    expect(stationOfPathname(pathname)).toBe(station)
  })

  it.each([
    ['working', null, '/working'],
    ['github', null, '/needs-you'],
    ['finished', {}, '/finished'],
    ['github', { forge: 'github' }, '/github'],
    ['github', { forge: 'gitlab' }, '/needs-you'],
    ['github', {}, '/needs-you'],
  ] as const)('opens %s in the scope %o at %s', (station, project, path) => {
    expect(stationPathIn(station, project)).toBe(path)
  })
})
