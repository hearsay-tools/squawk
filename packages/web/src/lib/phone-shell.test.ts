// @vitest-environment node
import type { CockpitNavigationItem } from '@open-mercato/cezar-api-client'
import { describe, expect, it } from 'vitest'

import { groundGroups } from '@/components/ground-menu/ground-groups'
import { visibleNavItems, workspaceNavItems } from '@/components/nav-items'
import { groundWithoutTabs, phoneTabs } from '@/lib/phone-shell'

type Mobile = CockpitNavigationItem['mobile']
const plugin = (id: string, order: number, over: Partial<CockpitNavigationItem> = {}): CockpitNavigationItem => ({
  id, scope: 'project', order, label: id, icon: 'file-text', target: { kind: 'page', path: `/${id}` }, ...over,
})
const link = (id: string, order: number, mobile: Mobile) => plugin(id, order, { mobile, target: { kind: 'route', path: `/api/v1/${id}` } })
const STATIONS = ['Needs you', 'Working', 'Finished', 'GitHub']

/** The labels of the tabs, and of the rows of the Ground sheet by group, for a project page. */
function phone(navigation: readonly CockpitNavigationItem[], { forge = true, pathname = '/p/x/needs-you' } = {}) {
  const projectItems = visibleNavItems({ forge, navigation })
  const tabs = phoneTabs(projectItems)
  const ground = groundWithoutTabs(groundGroups({ project: { name: 'x' }, projectItems, workspaceItems: workspaceNavItems(navigation), pathname }), tabs)
  return {
    tabs: tabs.map((item) => item.label), current: ground.map((group) => group.current?.label),
    ground: Object.fromEntries(ground.map(({ scope, items }) => [scope, items.map((item) => item.label)])),
  }
}

describe('the tabs of the phone', () => {
  it('are the stations when no plugin asks for one', () => {
    expect(phone([plugin('usage', 35)]).tabs).toEqual(STATIONS)
    expect(phone([], { forge: false }).tabs).toEqual(STATIONS.slice(0, 3))
  })

  it('give the free slots to plugin pages, in the merged order, and Ground has the rest', () => {
    const { tabs, ground } = phone([plugin('early', 5, { mobile: 'tab' }), plugin('late', 90, { mobile: 'tab' })])
    expect(tabs).toEqual(['early', ...STATIONS])
    expect(ground.project).toEqual(['Git', 'Skills', 'Workflows', 'late', 'Settings'])
  })

  it('keep every station, however many plugin pages come first in the order', () => {
    const { tabs, ground } = phone([plugin('first', 1, { mobile: 'tab' }), plugin('second', 2, { mobile: 'tab' })])
    expect(tabs).toEqual(['first', ...STATIONS])
    expect(ground.project).toContain('second')
  })

  it('give a second slot when the forge has none', () => {
    const { tabs, ground } = phone([plugin('early', 5, { mobile: 'tab' }), plugin('late', 90, { mobile: 'tab' })], { forge: false })
    expect(tabs).toEqual(['early', ...STATIONS.slice(0, 3), 'late'])
    expect(ground.project).toEqual(['Git', 'Skills', 'Workflows', 'Settings'])
  })

  it('give a slot to a page of the cockpit before a link that opens another page', () => {
    const { tabs, ground } = phone([link('manual', 1, 'tab'), plugin('page', 90, { mobile: 'tab' })])
    expect(tabs).toEqual([...STATIONS, 'page'])
    expect(ground.project).toContain('manual')
  })
})

describe('the Ground sheet', () => {
  it('has a workspace page that asks for a tab while a project is open', () => {
    expect(phone([plugin('costs', 95, { scope: 'workspace', mobile: 'tab' })]).ground.workspace).toEqual(['Tools', 'Hosts', 'Global settings', 'costs'])
  })

  it('marks the open page, unless that page has a tab', () => {
    const navigation = [plugin('early', 5, { mobile: 'tab' }), plugin('late', 90, { mobile: 'tab' })]
    expect(phone(navigation, { pathname: '/p/x/late' }).current).toEqual(['late', undefined])
    expect(phone(navigation, { pathname: '/p/x/early' }).current).toEqual([undefined, undefined])
  })

  it('drops a group whose every item has a tab', () => {
    const item = visibleNavItems().find((entry) => entry.id === 'needs-you')!
    expect(groundWithoutTabs([{ scope: 'project', label: 'x', items: [item], current: item }], [item])).toEqual([])
  })
})
