// @vitest-environment jsdom -- uses window
import { afterEach, describe, expect, it, vi } from 'vitest'

const basename = vi.hoisted(() => ({ value: undefined as string | undefined }))
vi.mock('@/lib/host-context', () => ({ getRouterBasename: () => basename.value }))

const { mainRegionProps } = await import('./app-shell-main-region')

describe('mainRegionProps', () => {
  afterEach(() => { basename.value = undefined })

  it('names the document path of the route <main> shows', () => {
    expect(mainRegionProps('/p/demo/tasks/run-1', '', false)['data-route-path']).toBe('/p/demo/tasks/run-1')
  })

  it('names the query of the route <main> shows', () => {
    expect(mainRegionProps('/p/demo/', '?origin=automations', false)['data-route-search']).toBe('?origin=automations')
  })

  it('prefixes a remote host basename so the path compares with location.pathname', () => {
    basename.value = '/h/remote-b'
    expect(mainRegionProps('/p/demo/new', '', false)['data-route-path']).toBe('/h/remote-b/p/demo/new')
  })

  it('keeps the slashless form of a remote host root', () => {
    basename.value = '/h/remote-b'
    window.history.replaceState(null, '', '/h/remote-b')
    try {
      expect(mainRegionProps('/', '', false)['data-route-path']).toBe('/h/remote-b')
      window.history.replaceState(null, '', '/h/remote-b/')
      expect(mainRegionProps('/', '', false)['data-route-path']).toBe('/h/remote-b/')
    } finally {
      window.history.replaceState(null, '', '/')
    }
  })

  it('locks <main> only on a task path the session layout owns', () => {
    expect(mainRegionProps('/p/demo/tasks/run-1', '', true)['data-session-layout']).toBe('')
    expect(mainRegionProps('/p/demo/tasks/run-1', '', false)['data-session-layout']).toBeUndefined()
    expect(mainRegionProps('/p/demo/new', '', true)['data-session-layout']).toBeUndefined()
  })
})
