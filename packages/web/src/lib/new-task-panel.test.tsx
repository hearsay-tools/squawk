import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { BrowserRouter, useLocation, useNavigate, useSearchParams, type To } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { useHealth, useProjects } from '@/api/queries'
import { resetNewTaskContent, showNewTaskForm } from '@/lib/new-task-content'
import {
  NewTaskPanelRouter,
  useNewTaskPanelNavigation,
  useNewTaskPanelProject,
  usePageEntryKey,
  type NewTaskPanelNavigation,
} from '@/lib/new-task-panel'
import { Link, Redirect } from '@/lib/project-router'

vi.mock('@/api/queries', () => ({ useHealth: vi.fn(), useProjects: vi.fn() }))

const registry = (bootProject: string, ...ids: string[]) => ({
  data: { bootProject, projects: ids.map((id) => ({ id, name: id, root: `/${id}`, status: 'ok' })) },
})

let go: (to: To | number, options?: { replace?: boolean; state?: unknown }) => void
let search: ReturnType<typeof useSearchParams>[1]
let panel: NewTaskPanelNavigation
const focus = vi.fn()

function Probe() {
  const location = useLocation()
  const navigate = useNavigate()
  go = (to, options) => void (typeof to === 'number' ? navigate(to) : navigate(to, options))
  search = useSearchParams()[1]
  panel = useNewTaskPanelNavigation() as NewTaskPanelNavigation
  return (
    <>
      <output data-testid="at">{location.pathname + location.search + location.hash}</output>
      <output data-testid="panel">{useNewTaskPanelProject() ?? 'closed'}</output>
      <output data-testid="key">{usePageEntryKey()}</output>
      <output data-testid="state">{JSON.stringify(location.state)}</output>
      <Link to="/p/a/new">New task</Link>
      <Link to="/p/a/working">Tower</Link>
      {location.pathname === '/moved' ? <Redirect to="/p/a/working" replace /> : null}
      {location.pathname === '/old' ? <Redirect to="/p/a/new" replace /> : null}
    </>
  )
}

const text = (id: string) => screen.getByTestId(id).textContent
const view = () => `${text('at')} | ${text('panel')}`
const step = (run: () => void) => act(async () => { run() })
/** A history step lands in a task of its own. */
const travel = (run: () => void) => act(async () => {
  const landed = new Promise((resolve) => window.addEventListener('popstate', resolve, { once: true }))
  run()
  await landed
})

function app(basename = '/') {
  return render(<BrowserRouter basename={basename}><NewTaskPanelRouter><Probe /></NewTaskPanelRouter></BrowserRouter>)
}

function start(at: string, state: unknown = null) {
  window.history.pushState({ usr: state, key: `start-${at}`, idx: 0 }, '', at)
  return app()
}

beforeEach(() => {
  vi.mocked(useProjects).mockReturnValue(registry('a', 'a', 'b') as unknown as ReturnType<typeof useProjects>)
  vi.mocked(useHealth).mockReturnValue({ data: undefined } as ReturnType<typeof useHealth>)
  showNewTaskForm('form', focus)
})
afterEach(() => {
  cleanup()
  resetNewTaskContent()
  focus.mockReset()
})

describe('opening and closing', () => {
  it('New task opens the panel beside the page', async () => {
    start('/p/a/needs-you?x=1#h')
    await step(() => go('/p/a/new'))
    expect(view()).toBe('/p/a/needs-you?x=1#h | a')
  })

  it('Back closes the panel and Forward shows it again', async () => {
    start('/p/a/needs-you')
    await step(() => go('/p/a/new'))
    await travel(() => window.history.back())
    expect(view()).toBe('/p/a/needs-you | closed')
    await travel(() => window.history.forward())
    expect(view()).toBe('/p/a/needs-you | a')
  })

  it('X takes the entry of the panel away, so Back then leaves the page', async () => {
    start('/p/a/working')
    await step(() => go('/p/a/needs-you'))
    await step(() => go('/p/a/new'))
    await travel(() => panel.close())
    expect(view()).toBe('/p/a/needs-you | closed')
    await travel(() => window.history.back())
    expect(view()).toBe('/p/a/working | closed')
  })

  it('a second X before the first one lands does nothing', async () => {
    start('/p/a/working')
    await step(() => go('/p/a/needs-you'))
    await step(() => go('/p/a/new'))
    await travel(() => { panel.close(); panel.close() })
    expect(view()).toBe('/p/a/needs-you | closed')
  })

  it('a link directly after X opens its page, without the panel', async () => {
    start('/p/a/needs-you')
    await step(() => go('/p/a/new'))
    await travel(() => { panel.close(); fireEvent.click(screen.getByText('Tower')) })
    expect(view()).toBe('/p/a/working | closed')
    await travel(() => window.history.back())
    expect(view()).toBe('/p/a/needs-you | closed')
  })

  it('a step back that the browser drops still closes the panel, and the links go on', async () => {
    start('/p/a/needs-you')
    await step(() => go('/p/a/new'))
    const back = vi.spyOn(window.history, 'go').mockImplementation(() => {})
    vi.useFakeTimers()
    await step(() => { panel.close(); go('/p/a/working') })
    expect(view()).toBe('/p/a/needs-you | a')
    await step(() => { vi.advanceTimersByTime(500) })
    expect(view()).toBe('/p/a/working | closed')
    const entries = window.history.length
    // The step lands late: the link does not run again.
    await step(() => { window.dispatchEvent(new PopStateEvent('popstate')) })
    expect(window.history.length).toBe(entries)
    vi.useRealTimers()
    back.mockRestore()
  })

  it('X on a page that a link opened stays on that page', async () => {
    start('/p/a/needs-you')
    await step(() => go('/p/a/new'))
    await step(() => go('/p/a/working'))
    expect(view()).toBe('/p/a/working | a')
    await step(() => panel.close())
    expect(view()).toBe('/p/a/working | closed')
    // The entry of the first page still has its panel.
    await travel(() => window.history.back())
    expect(view()).toBe('/p/a/needs-you | a')
  })

  it('Back after a link shows the first page with the panel, and Back again closes it', async () => {
    start('/p/a/needs-you')
    await step(() => go('/p/a/new'))
    await step(() => go('/p/a/working'))
    await travel(() => go(-1))
    expect(view()).toBe('/p/a/needs-you | a')
    await travel(() => go(-1))
    expect(view()).toBe('/p/a/needs-you | closed')
  })

  it('opening and closing keep the key of the page entry', async () => {
    start('/p/a/needs-you')
    const key = text('key')
    await step(() => go('/p/a/new'))
    expect(text('key')).toBe(key)
    await travel(() => panel.close())
    expect(text('key')).toBe(key)
    await step(() => go('/p/a/new'))
    await step(() => go('/p/a/working'))
    const other = text('key')
    expect(other).not.toBe(key)
    await step(() => panel.close())
    expect(text('key')).toBe(other)
  })

  it('New task with the panel open puts the focus in the prompt', async () => {
    start('/p/a/needs-you')
    await step(() => go('/p/a/new'))
    const entries = window.history.length
    await step(() => fireEvent.click(screen.getByText('New task')))
    expect(focus).toHaveBeenCalledOnce()
    expect(window.history.length).toBe(entries)
    expect(view()).toBe('/p/a/needs-you | a')
  })

  it('a reload keeps the panel open', async () => {
    const page = start('/p/a/needs-you')
    await step(() => go('/p/a/new'))
    page.unmount()
    app()
    expect(view()).toBe('/p/a/needs-you | a')
    await travel(() => panel.close())
    expect(view()).toBe('/p/a/needs-you | closed')
  })
})

describe('pages and projects beside the panel', () => {
  it.each([
    ['a tab or an item of the page', '/p/a/tasks/1/changes', 'a'],
    ['a search only', { search: '?q=x' }, 'a'],
    ['a hash only', { hash: '#part' }, 'a'],
    ['All projects', '/needs-you', 'a'],
    ['the boot project by its other address', '/p/default/working', 'a'],
    ['another project', '/p/b/working', 'closed'],
  ] as const)('%s', async (_name, to, open) => {
    start('/p/a/needs-you')
    await step(() => go('/p/a/new'))
    await step(() => go(to))
    expect(text('panel')).toBe(open)
    expect(text('at')).not.toBe('/p/a/needs-you')
  })

  it('a filter of the page keeps the panel, pushed or replaced', async () => {
    start('/p/a/working')
    await step(() => go('/p/a/new'))
    await step(() => search({ q: 'one' }, { replace: true }))
    expect(view()).toBe('/p/a/working?q=one | a')
    await step(() => search({ q: 'two' }))
    expect(view()).toBe('/p/a/working?q=two | a')
    await step(() => panel.close())
    expect(view()).toBe('/p/a/working?q=two | closed')
  })

  /** The page before, the page, and its panel. */
  const openOnSecondPage = async () => {
    start('/p/a/needs-you')
    await step(() => go('/p/a/working'))
    await step(() => go('/p/a/new'))
  }
  const filter = (q: string) => search({ q }, { replace: true })

  it.each([['one filter', ['one']], ['two filters', ['one', 'two']]])('after %s Close keeps the filter, and one Back leaves the page', async (_name, filters) => {
    await openOnSecondPage()
    for (const q of filters) await step(() => filter(q))
    const key = text('key')
    await travel(() => panel.close())
    expect(view()).toBe(`/p/a/working?q=${filters.at(-1)} | closed`)
    expect(text('key')).toBe(key)
    await travel(() => window.history.back())
    expect(view()).toBe('/p/a/needs-you | closed')
  })

  it('after a filter Back takes the panel and the filter away, and Forward brings them again', async () => {
    await openOnSecondPage()
    await step(() => filter('one'))
    await travel(() => window.history.back())
    expect(view()).toBe('/p/a/working | closed')
    await travel(() => window.history.forward())
    expect(view()).toBe('/p/a/working?q=one | a')
  })

  it('a filter while Close is on its way stays, and one Back leaves the page', async () => {
    await openOnSecondPage()
    await step(() => filter('one'))
    await travel(() => { panel.close(); filter('two') })
    expect(view()).toBe('/p/a/working?q=two | closed')
    await travel(() => window.history.back())
    expect(view()).toBe('/p/a/needs-you | closed')
  })

  it('after a replace to a page without a project Close stays there, with the state of the caller', async () => {
    await openOnSecondPage()
    await step(() => go('/needs-you', { replace: true, state: { from: 'redirect' } }))
    expect(view()).toBe('/needs-you | a')
    await travel(() => panel.close())
    expect(view()).toBe('/needs-you | closed')
    expect(JSON.parse(text('state') ?? '')).toMatchObject({ from: 'redirect' })
    await travel(() => window.history.back())
    expect(view()).toBe('/p/a/needs-you | closed')
  })

  it('a relative target keeps the panel', async () => {
    start('/p/a/tasks/1')
    await step(() => go('/p/a/new'))
    await step(() => go('changes'))
    expect(text('panel')).toBe('a')
  })

  it('merges the state that a caller sets', async () => {
    start('/p/a/needs-you', { from: 'page' })
    await step(() => go('/p/a/new'))
    expect(JSON.parse(text('state') ?? '')).toMatchObject({ from: 'page' })
    await step(() => go('/p/a/working', { state: { from: 'link' } }))
    expect(JSON.parse(text('state') ?? '')).toEqual({ from: 'link', newTaskPanel: { project: 'a' } })
  })

  it('goes from All projects to its project and back', async () => {
    start('/needs-you')
    await step(() => go('/p/a/new'))
    await step(() => go('/p/a/needs-you'))
    expect(view()).toBe('/p/a/needs-you | a')
    await step(() => go('/needs-you'))
    expect(view()).toBe('/needs-you | a')
  })

  it('keeps the panel of a project that is not the default on All projects', async () => {
    start('/p/b/needs-you')
    await step(() => go('/p/b/new'))
    await step(() => go('/needs-you'))
    expect(view()).toBe('/needs-you | b')
    await step(() => go('/p/a/new'))
    expect(focus).toHaveBeenCalledOnce()
    expect(view()).toBe('/needs-you | b')
  })
})

describe('the page /new', () => {
  it.each([
    ['another project, from a project', '/p/a/needs-you', '/p/b/new'],
    ['another project, from All projects', '/needs-you', '/p/b/new'],
    ['a prefilled link', '/p/a/needs-you', '/p/a/new?skill=x'],
  ])('stays a page: %s', async (_name, from, to) => {
    start(from)
    await step(() => go(to))
    expect(view()).toBe(`${to} | closed`)
  })

  it('a replace and a redirect go to the page', async () => {
    start('/p/a/needs-you')
    await step(() => go('/p/a/new', { replace: true }))
    expect(view()).toBe('/p/a/new | closed')
    await step(() => go('/old'))
    expect(view()).toBe('/p/a/new | closed')
  })

  it('a redirect from one address of the page to another is not a focus', async () => {
    start('/new')
    await step(() => go('/p/a/new', { replace: true }))
    expect(view()).toBe('/p/a/new | closed')
    expect(focus).not.toHaveBeenCalled()
  })

  it('New task on the page puts the focus in the form', async () => {
    start('/p/a/new')
    await step(() => fireEvent.click(screen.getByText('New task')))
    await step(() => go('/p/a/new'))
    expect(focus).toHaveBeenCalledTimes(2)
    expect(view()).toBe('/p/a/new | closed')
  })

  it('the project picker opens the page of the other project, and Back returns', async () => {
    start('/p/a/needs-you')
    await step(() => go('/p/a/new'))
    await step(() => panel.openPage('b'))
    expect(view()).toBe('/p/b/new | closed')
    await travel(() => go(-1))
    expect(view()).toBe('/p/a/needs-you | a')
  })

  it('is what New task opens on All projects until the projects load', async () => {
    vi.mocked(useProjects).mockReturnValue({ data: undefined } as ReturnType<typeof useProjects>)
    start('/needs-you')
    await step(() => go('/p/default/new'))
    expect(view()).toBe('/p/default/new | closed')
  })
})

describe('the address of the boot project', () => {
  const loading = { data: undefined, isError: false } as ReturnType<typeof useProjects>
  const failed = { data: undefined, isError: true } as unknown as ReturnType<typeof useProjects>
  const tree = () => <BrowserRouter><NewTaskPanelRouter><Probe /></NewTaskPanelRouter></BrowserRouter>
  async function openCold() {
    vi.mocked(useProjects).mockReturnValue(loading)
    const { rerender } = start('/p/default/working')
    await step(() => go('/p/default/new'))
    expect(view()).toBe('/p/default/working | default')
    return () => step(() => rerender(tree()))
  }

  it('gives the panel the project when the projects load, and the redirect keeps it', async () => {
    const answered = await openCold()
    vi.mocked(useProjects).mockReturnValue(registry('a', 'a', 'b') as unknown as ReturnType<typeof useProjects>)
    await answered()
    expect(view()).toBe('/p/default/working | a')
    await step(() => go('/p/a/working', { replace: true }))
    expect(view()).toBe('/p/a/working | a')
  })

  it('takes the project from health when the projects do not load', async () => {
    const answered = await openCold()
    vi.mocked(useProjects).mockReturnValue(failed)
    vi.mocked(useHealth).mockReturnValue({ data: { bootProject: 'a' } } as ReturnType<typeof useHealth>)
    await answered()
    await step(() => go('/p/a/working', { replace: true }))
    expect(view()).toBe('/p/a/working | a')
  })

  it('has no panel when there is no boot project', async () => {
    const answered = await openCold()
    vi.mocked(useProjects).mockReturnValue({ data: { bootProject: null, projects: [] } } as unknown as ReturnType<typeof useProjects>)
    await answered()
    expect(view()).toBe('/p/default/working | closed')
    await step(() => go('/p/default/new'))
    expect(view()).toBe('/p/default/new | closed')
  })
})

it('a redirect that waits while the panel opens still goes to its page', async () => {
  start('/p/a/needs-you')
  await step(() => { go('/moved'); go('/p/a/new') })
  expect(view()).toBe('/p/a/working | a')
})

describe('the answer to a start', () => {
  it('closes the panel of its project', async () => {
    start('/p/a/needs-you')
    await step(() => go('/p/a/new'))
    await step(() => go('/p/a/working'))
    await step(() => panel.close('a'))
    expect(view()).toBe('/p/a/working | closed')
  })

  it('leaves a closed panel, another page and the panel of another project alone', async () => {
    start('/p/a/needs-you')
    await step(() => panel.close('a'))
    expect(view()).toBe('/p/a/needs-you | closed')
    await step(() => go('/p/b/needs-you'))
    await step(() => go('/p/b/new'))
    await step(() => panel.close('a'))
    expect(view()).toBe('/p/b/needs-you | b')
  })
})

it('works below the address of another host', async () => {
  window.history.pushState({ usr: null, key: 'h', idx: 0 }, '', '/hosts/h1/p/a/needs-you')
  app('/hosts/h1')
  await step(() => go('/p/a/new'))
  expect(view()).toBe('/p/a/needs-you | a')
  await step(() => go('/p/a/working'))
  expect(view()).toBe('/p/a/working | a')
  await step(() => panel.openPage('b'))
  expect(view()).toBe('/p/b/new | closed')
})
