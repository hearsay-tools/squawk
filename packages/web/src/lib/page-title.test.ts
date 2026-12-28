// @vitest-environment node

import { automationsScreen, bundledNavigation } from '@/test/navigation.testkit'
import { describe, expect, it } from 'vitest'

import { pageTitleContext } from '@/lib/page-title'

describe('pageTitleContext for plugin screen sub-routes', () => {
  it.each([
    ['/p/acme-api/automations', 'Automations'],
    ['/p/acme-api/automations/new', 'Automations / New automation'],
    ['/p/acme-api/automations/a1', 'Automations / Edit automation'],
    ['/p/acme-api/automations/a1/log', 'Automations'],
  ])('labels %s as %s from registered screen subRoutes', (pathname, pageLabel) => {
    expect(pageTitleContext(pathname, bundledNavigation(), [automationsScreen])).toEqual({ pageLabel, taskId: null })
  })

  it('labels arbitrary plugin screen sub-routes even without navigation entries', () => {
    const notesScreen = {
      id: 'notes',
      scope: 'project' as const,
      route: '/notes',
      title: 'Notes',
      entryUrl: '/api/v1/cockpit/screens/notes/entry.mjs',
      subRoutes: [
        { path: 'new', title: 'New note' },
        { path: ':noteId', title: 'Edit note' },
        { path: ':noteId/history' },
      ],
    }
    expect(pageTitleContext('/p/acme-api/notes', [], [notesScreen])).toEqual({ pageLabel: 'Notes', taskId: null })
    expect(pageTitleContext('/p/acme-api/notes/new', [], [notesScreen])).toEqual({ pageLabel: 'Notes / New note', taskId: null })
    expect(pageTitleContext('/p/acme-api/notes/42', [], [notesScreen])).toEqual({ pageLabel: 'Notes / Edit note', taskId: null })
    expect(pageTitleContext('/p/acme-api/notes/42/history', [], [notesScreen])).toEqual({ pageLabel: 'Notes', taskId: null })
    expect(pageTitleContext('/p/acme-api/automations/new', bundledNavigation(), [])).toEqual({ pageLabel: 'Automations', taskId: null })
  })
})

describe('pageTitleContext for Git sections', () => {
  it.each([
    ['/p/acme-api/git', 'Git'],
    ['/p/acme-api/git/commits/abc123', 'Git'],
    ['/p/acme-api/git/not-landed', 'Git / Not landed'],
    ['/p/acme-api/git/branches', 'Git / All branches'],
    ['/p/acme-api/git/changes', 'Git / Uncommitted changes'],
    ['/p/acme-api/git/cleanup', 'Git / Cleanup'],
  ])('labels %s as %s', (pathname, pageLabel) => {
    expect(pageTitleContext(pathname)).toEqual({ pageLabel, taskId: null })
  })
})

describe('pageTitleContext for Reports and core task views', () => {
  it('returns null for removed /activity routes and labels /working and /finished without an Activity plugin (hearsay-tools/squawk#5453)', () => {
    expect(pageTitleContext('/activity', bundledNavigation())).toEqual({ pageLabel: null, taskId: null })
    expect(pageTitleContext('/p/acme-api/activity', bundledNavigation())).toEqual({ pageLabel: null, taskId: null })
    expect(pageTitleContext('/working', [])).toEqual({ pageLabel: 'Working', taskId: null })
    expect(pageTitleContext('/p/acme-api/working', [])).toEqual({ pageLabel: 'Working', taskId: null })
    expect(pageTitleContext('/finished', [])).toEqual({ pageLabel: 'Finished', taskId: null })
    expect(pageTitleContext('/p/acme-api/finished', [])).toEqual({ pageLabel: 'Finished', taskId: null })
  })

  it('labels /reports unless the reports plugin is absent', () => {
    expect(pageTitleContext('/p/acme-api/reports')).toEqual({ pageLabel: null, taskId: null })
    expect(pageTitleContext('/p/acme-api/reports', bundledNavigation())).toEqual({ pageLabel: 'Reports', taskId: null })
    expect(pageTitleContext('/p/acme-api/reports', [])).toEqual({ pageLabel: null, taskId: null })
  })
})

describe('pageTitleContext for GitHub detail', () => {
  it.each([
    ['/p/acme-api/github/issues/42', 'GitHub / #42'],
    ['/p/acme-api/github/prs/17', 'GitHub / #17'],
    ['/p/acme-api/github/prs/17/changes', 'GitHub / #17'],
    ['/p/acme-api/github', 'GitHub'],
    ['/p/acme-api/github/prs', 'GitHub'],
  ])('labels %s as %s', (pathname, pageLabel) => {
    expect(pageTitleContext(pathname)).toEqual({ pageLabel, taskId: null })
  })
})

it.each(['/needs-you', '/p/acme-api/needs-you'])('labels %s without an Activity plugin', pathname => {
  expect(pageTitleContext(pathname, [])).toEqual({ pageLabel: 'Needs you', taskId: null })
})

describe('GitHub filter titles', () => {
  it.each([
    ['/github', 'assigned', 'GitHub / Assigned to me'],
    ['/github/prs', 'all', 'GitHub / All open'],
    ['/github/prs', 'review', 'GitHub / Review requested'],
    ['/github', 'review', 'GitHub'],
    ['/github/prs', 'assigned', 'GitHub'],
    ['/github', 'unknown', 'GitHub'],
    ['/github/issues/5', 'assigned', 'GitHub / #5'],
    ['/working', 'all', 'Working'],
  ])('%s?filter=%s names %s', (path, filter, label) => {
    expect(pageTitleContext(`/p/demo${path}`, undefined, undefined, undefined, `?filter=${filter}`).pageLabel).toBe(label)
  })
})
