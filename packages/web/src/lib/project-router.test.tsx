import { cleanup, render, screen } from '@testing-library/react'
import { useContext, useEffect } from 'react'
import { MemoryRouter, Outlet, Route, Routes, UNSAFE_NavigationContext, useLocation } from 'react-router'
import { afterEach, describe, expect, it } from 'vitest'

import { ProjectScopeProvider } from '@/api/project-scope-context'
import { WorkspaceProjectContext, Link, Navigate, pathnameProjectId, scopeTo, stripProjectPrefix } from './project-router'

afterEach(cleanup)

describe('pathnameProjectId', () => {
  it('reads the /p/:projectId prefix', () => {
    expect(pathnameProjectId('/p/cezar/tasks/abc')).toBe('cezar')
    expect(pathnameProjectId('/p/cezar')).toBe('cezar')
    expect(pathnameProjectId('/p/my%20proj/git')).toBe('my proj')
  })

  it('answers null for flat paths — and never mistakes lookalikes', () => {
    expect(pathnameProjectId('/tasks/abc')).toBeNull()
    expect(pathnameProjectId('/proxy/x')).toBeNull()
    expect(pathnameProjectId('/p')).toBeNull()
    expect(pathnameProjectId('/p/')).toBeNull()
  })
})

describe('stripProjectPrefix', () => {
  it('returns the flat route-map pathname', () => {
    expect(stripProjectPrefix('/p/cezar/git/commits')).toBe('/git/commits')
    expect(stripProjectPrefix('/p/cezar')).toBe('/')
    expect(stripProjectPrefix('/p/cezar/')).toBe('/')
  })

  it('is the identity for unprefixed paths', () => {
    expect(stripProjectPrefix('/git/commits')).toBe('/git/commits')
    expect(stripProjectPrefix('/')).toBe('/')
  })
})

describe('scopeTo', () => {
  it('prefixes string targets, keeping search and hash', () => {
    expect(scopeTo('cezar', '/new')).toBe('/p/cezar/new')
    expect(scopeTo('cezar', '/skills?skill=x')).toBe('/p/cezar/skills?skill=x')
    expect(scopeTo('cezar', '/')).toBe('/p/cezar/')
  })

  it('prefixes partial-path objects', () => {
    expect(scopeTo('cezar', { pathname: '/skills', search: '?skill=x' })).toEqual({
      pathname: '/p/cezar/skills',
      search: '?skill=x',
    })
  })

  it('scopes project-only targets with the workspace project, not workspace links', () => {
    expect(scopeTo(null, '/new', 'default')).toBe('/p/default/new')
    expect(scopeTo(null, { pathname: '/tasks/x' }, 'default')).toEqual({ pathname: '/p/default/tasks/x' })
    for (const to of ['/', '/working', '/needs-you', '/finished', '/tools', '/settings/global/projects', '/custom']) {
      expect(scopeTo(null, to, 'default')).toBe(to)
    }
  })

  it('leaves relative and already-scoped targets alone', () => {
    expect(scopeTo('cezar', 'commits')).toBe('commits')
    expect(scopeTo('cezar', '/p/other/tasks/x')).toBe('/p/other/tasks/x')
  })

  it('percent-encodes the project id', () => {
    expect(scopeTo('my proj', '/new')).toBe('/p/my%20proj/new')
  })
})

describe('Link', () => {
  it('scopes from the ProjectScopeProvider when one is mounted', () => {
    render(
      <MemoryRouter initialEntries={['/p/cezar/']}>
        <ProjectScopeProvider projectId="cezar">
          <Link to="/new">New task</Link>
        </ProjectScopeProvider>
      </MemoryRouter>,
    )
    expect(screen.getByRole('link', { name: 'New task' }).getAttribute('href')).toBe('/p/cezar/new')
  })

  it("falls back to the URL's own prefix — the app shell renders outside the provider", () => {
    render(
      <MemoryRouter initialEntries={['/p/cezar/git']}>
        <Link to="/new">New task</Link>
      </MemoryRouter>,
    )
    expect(screen.getByRole('link', { name: 'New task' }).getAttribute('href')).toBe('/p/cezar/new')
  })

  it('links to the selected fallback project from a workspace page', () => {
    render(
      <MemoryRouter initialEntries={['/tools']}>
        <WorkspaceProjectContext.Provider value="demo"><Link to="/new">New task</Link></WorkspaceProjectContext.Provider>
      </MemoryRouter>,
    )
    expect(screen.getByRole('link', { name: 'New task' }).getAttribute('href')).toBe('/p/demo/new')
  })
})

/** The location the router committed, for assertions. */
function Shown() {
  return <output>{useLocation().pathname}</output>
}

/** A user navigation that reaches history after the index redirect commits but before its
 *  passive effect runs: this earlier sibling's passive effect runs first. In the browser, React Router writes the click to
 *  history at once and commits it later in a transition (hearsay-tools/squawk#5503). */
function ClickNewTaskBeforeRedirect() {
  const { navigator } = useContext(UNSAFE_NavigationContext)
  useEffect(() => navigator.push('/p/demo/new'), [navigator])
  return null
}

function projectIndex(early: boolean) {
  return (
    <MemoryRouter initialEntries={['/p/demo/']}>
      <Routes>
        <Route path="/p/:projectId" element={<>{early ? <ClickNewTaskBeforeRedirect /> : null}<Outlet /></>}>
          <Route index element={<Navigate to="/needs-you" replace />} />
          <Route path="*" element={<Shown />} />
        </Route>
      </Routes>
    </MemoryRouter>
  )
}

describe('Navigate', () => {
  it('redirects the project index to Needs you', async () => {
    render(projectIndex(false))
    expect((await screen.findByRole('status')).textContent).toBe('/p/demo/needs-you')
  })

  it('yields to a navigation that reached history before the redirect effect ran', async () => {
    render(projectIndex(true))
    expect((await screen.findByRole('status')).textContent).toBe('/p/demo/new')
  })
})
