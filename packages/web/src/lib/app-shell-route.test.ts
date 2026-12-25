// @vitest-environment node
import { describe, expect, it } from 'vitest'

import { isToolsPathname, shellRoute, taskPathnameId } from './app-shell-route'

type Row = {
  pathname: string
  search?: string | undefined
  keyboardOpen?: boolean
  activeTo: string | null
  label: string | null
  projectId: string | null
  newTask?: boolean
  pushed?: boolean
  showTabBar: boolean
  gitRepositoryView?: boolean
}

const rows: Row[] = [
  { pathname: '/needs-you', activeTo: '/needs-you', label: 'Needs you', projectId: null, showTabBar: true },
  { pathname: '/p/cezarion/needs-you', activeTo: '/needs-you', label: 'Needs you', projectId: 'cezarion', showTabBar: true },
  { pathname: '/p/cezarion/needs-you', keyboardOpen: true, activeTo: '/needs-you', label: 'Needs you', projectId: 'cezarion', showTabBar: false },
  { pathname: '/p/cezarion/working', activeTo: '/working', label: 'Working', projectId: 'cezarion', showTabBar: true },
  { pathname: '/p/cezarion/finished', activeTo: '/finished', label: 'Finished', projectId: 'cezarion', showTabBar: true },
  // `/new` lights the New task button, not a nav item, so the routed label is absent.
  { pathname: '/new', activeTo: null, label: null, projectId: null, showTabBar: true },
  { pathname: '/p/cezarion/new', activeTo: '/new', label: null, projectId: 'cezarion', newTask: true, showTabBar: true },
  { pathname: '/p/cezarion/new', keyboardOpen: true, activeTo: '/new', label: null, projectId: 'cezarion', newTask: true, showTabBar: false },
  { pathname: '/p/cezarion/tasks/abc', activeTo: null, label: null, projectId: 'cezarion', pushed: true, showTabBar: false },
  { pathname: '/tasks/abc/files', activeTo: null, label: null, projectId: null, showTabBar: true },
  { pathname: '/p/cezarion/git', activeTo: '/git', label: 'Git', projectId: 'cezarion', showTabBar: true },
  { pathname: '/p/cezarion/git', search: '?view=other', activeTo: '/git', label: 'Git', projectId: 'cezarion', showTabBar: true },
  { pathname: '/p/cezarion/git', search: '?view=repo', activeTo: '/git', label: 'Git', projectId: 'cezarion', showTabBar: true, gitRepositoryView: true },
  { pathname: '/git', search: '?view=repo', activeTo: null, label: null, projectId: null, showTabBar: true },
  { pathname: '/git/branches', activeTo: null, label: null, projectId: null, showTabBar: true },
  { pathname: '/p/cezarion/github/issues/3', activeTo: '/github', label: 'GitHub', projectId: 'cezarion', showTabBar: false, pushed: true },
  { pathname: '/github/prs/7/changes', activeTo: null, label: null, projectId: null, showTabBar: true },
  { pathname: '/p/my%20project/skills', activeTo: '/skills', label: 'Skills', projectId: 'my project', showTabBar: true },
  { pathname: '/tools', activeTo: null, label: null, projectId: null, showTabBar: true },
]

describe('shellRoute', () => {
  it.each(rows)('$pathname$search (keyboard open: $keyboardOpen)', (row) => {
    const route = shellRoute(row.pathname, row.search ?? '', row.keyboardOpen ?? false)
    expect({
      activeTo: route.activeTo,
      label: route.current?.label ?? null,
      projectId: route.currentProjectId,
      newTask: route.newTask,
      pushed: route.pushed,
      showTabBar: route.showTabBar,
      gitRepositoryView: route.gitRepositoryView,
    }).toEqual({
      activeTo: row.activeTo,
      label: row.label,
      projectId: row.projectId,
      newTask: row.newTask ?? false,
      pushed: row.pushed ?? false,
      showTabBar: row.showTabBar,
      gitRepositoryView: row.gitRepositoryView ?? false,
    })
  })
})

describe('isToolsPathname', () => {
  it.each(['/tools', '/tools/', '/Tools', '/TOOLS//'])('matches %s, as routing does', (pathname) => {
    expect(isToolsPathname(pathname)).toBe(true)
  })

  it.each(['/', '/toolsx', '/tools/x', '/p/cezarion/tools', '/settings/tools'])('does not match %s', (pathname) => {
    expect(isToolsPathname(pathname)).toBe(false)
  })
})

describe('taskPathnameId', () => {
  it.each([
    ['/p/x/tasks/123', '123'],
    ['/p/x/tasks/%3123/changes', '123'],
    ['/p/x/tasks/%zz', '%zz'],
    ['/p/x/tasks', null],
  ])('reads %s as the task route does', (pathname, id) => {
    expect(taskPathnameId(pathname)).toBe(id)
  })
})
