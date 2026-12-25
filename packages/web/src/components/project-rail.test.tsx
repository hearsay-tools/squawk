import { bundledNavigation } from '@/test/navigation.testkit'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { ProjectListEntry } from '@open-mercato/cezar-api-client'
import { ProjectRail, ProjectRailPlaceholder, type ProjectRailProps } from '@/components/project-rail'
import { ThemeProvider } from '@/components/theme-provider'
import { PROJECT_RAIL_EXPANDED_STORAGE_KEY } from '@/lib/project-rail-expanded'
import type { ProjectSignal } from '@/lib/project-signal'

const sortableChunk = vi.hoisted(() => ({ pending: Promise.resolve() }))
// A stand-in with an uncontrolled input: a remount would reset what was typed.
vi.mock('./create-project-dialog', () => ({
  CreateProjectDialog: ({ open }: { open: boolean }) => open ? <div role="dialog" aria-label="New project"><input aria-label="Project name" /></div> : null,
}))

vi.mock('./project-switch/sortable-projects', async (importOriginal) => {
  await sortableChunk.pending
  return importOriginal()
})

beforeEach(() => {
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} }))
})

afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.unstubAllGlobals()
  localStorage.clear()
  setViewport(1024)
})

/** jsdom's window is 1024px wide: too narrow for the expanded rail beside a 264px sidebar. */
function setViewport(width: number) {
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: width })
}

const project = (id: string, name = id): ProjectListEntry => ({
  id,
  name,
  root: `/home/me/${id}`,
  addedAt: '2026-07-01T00:00:00.000Z',
  lastOpenedAt: '2026-07-20T12:00:00.000Z',
  source: 'local',
  status: 'ok',
  branch: 'main',
})

const signal = (overrides: Partial<ProjectSignal> = {}): ProjectSignal => ({
  needsYou: 0,
  failedUnread: 0,
  inMotion: 0,
  finishedUnread: 0,
  ...overrides,
})

function renderRail(props: Partial<ProjectRailProps> = {}, entry = '/p/toolkit-dev/') {
  return render(
    <ThemeProvider>
      <MemoryRouter initialEntries={[entry]}>
        <ProjectRail
          projects={[project('toolkit-dev'), project('open_mercato')]}
          signals={new Map()}
          navigation={bundledNavigation()}
          version="0.15.0"
          {...props}
        />
      </MemoryRouter>
    </ThemeProvider>,
  )
}

const mark = (id: string) => document.querySelector(`[data-slot="rail-project"][data-project-id="${id}"]`) as HTMLElement
const counter = (id: string) => mark(id).querySelector<HTMLElement>('[data-slot="attention-count"]')
const dot = (id: string) => mark(id).querySelector<HTMLElement>('[data-slot="attention-dot"]')
/** The badge as `tone:count` plus the dot's tone, or null where it draws nothing. */
const badge = (id: string) => {
  const count = counter(id)
  return count ? { count: `${count.getAttribute('data-signal-tone')}:${count.textContent}`, dot: dot(id)?.getAttribute('data-signal-tone') ?? null } : null
}

describe('ProjectRail layout', () => {
  it('is a labelled nav with the app mark, a mark per project in registry order, and the bottom group', () => {
    renderRail()
    const nav = screen.getByRole('navigation', { name: 'Projects' })
    expect(nav.getAttribute('data-expanded')).toBe('false')
    expect(within(nav).getByAltText(`Squawk v0.15.0`)).toBeTruthy()
    expect([...document.querySelectorAll('[data-slot="rail-project"]')].map((el) => el.getAttribute('data-project-id'))).toEqual([
      'toolkit-dev',
      'open_mercato',
    ])
    expect(within(nav).getByRole('link', { name: 'Needs you' }).getAttribute('href')).toBe('/needs-you')
    expect(within(nav).getByRole('link', { name: 'Working' }).getAttribute('href')).toBe('/working')
    expect(within(nav).getByRole('link', { name: 'Finished' }).getAttribute('href')).toBe('/finished')
    expect(within(nav).getByRole('link', { name: 'Global settings' }).getAttribute('href')).toBe('/settings/global/appearance')
    expect(within(nav).getByRole('button', { name: /^Theme:/ })).toBeTruthy()
    expect(within(nav).getByRole('button', { name: 'Add project' })).toBeTruthy()
  })

  it('bounds workspace link scrolling separately from projects and the theme control', () => {
    const navigation = bundledNavigation()
    for (let i = 0; i < 20; i++) {
      navigation.push({
        id: `tool-${i}`, order: 40 + i, scope: 'workspace', label: `Tool ${i}`, icon: 'zap',
        target: { kind: 'route', path: `/api/v1/tool-${i}` },
      })
    }
    renderRail({ navigation })
    const links = screen.getByRole('link', { name: 'Tool 19' }).closest('.overflow-y-auto')
    expect(links).toBeTruthy()
    expect(links?.contains(screen.getByRole('link', { name: 'Tool 0' }))).toBe(true)
    expect(links?.contains(mark('toolkit-dev'))).toBe(false)
    expect(links?.contains(screen.getByRole('button', { name: /^Theme:/ }))).toBe(false)
    expect(links?.parentElement?.classList.contains('max-h-1/2')).toBe(true)
  })

  it('names the app without a version until health has one', () => {
    renderRail({ version: null })
    expect(screen.getByAltText(`Squawk`)).toBeTruthy()
  })

  it('shows two lower-case letters per project and links each mark to its project', () => {
    renderRail()
    const link = within(mark('open_mercato')).getByRole('link')
    expect(link.textContent).toBe('om')
    expect(link.getAttribute('href')).toBe('/p/open_mercato/needs-you')
    expect(within(mark('toolkit-dev')).getByRole('link').textContent).toBe('td')
  })

  it('marks the URL project as current, and only that one', () => {
    renderRail()
    expect(within(mark('toolkit-dev')).getByRole('link').getAttribute('aria-current')).toBe('page')
    expect(within(mark('open_mercato')).getByRole('link').getAttribute('aria-current')).toBeNull()
    // An inactive mark keeps a visible edge: its muted fill alone is pale on the light rail (hearsay-tools/squawk#5125).
    expect(within(mark('open_mercato')).getByRole('link').className.split(' ')).toContain('border-border')
  })

  it('has no current project on a global route, and lights the global icon instead', () => {
    renderRail({}, '/settings/global/agents')
    expect(document.querySelector('[data-slot="rail-current-bar"]')).toBeNull()
    expect(screen.getByRole('link', { name: 'Global settings' }).getAttribute('aria-current')).toBe('page')
    expect(screen.getByRole('link', { name: 'Needs you' }).getAttribute('aria-current')).toBeNull()
  })

  it('lights Working on the global working route', () => {
    renderRail({}, '/working')
    expect(screen.getByRole('link', { name: 'Working' }).getAttribute('aria-current')).toBe('page')
    expect(document.querySelector('[data-slot="rail-current-bar"]')).toBeNull()
  })

  // hearsay-tools/squawk#4881, hearsay-tools/squawk#5453: each global route lights its own bottom-group link and no project.
  it.each([
    ['/needs-you', 'Needs you'],
    ['/working', 'Working'],
    ['/finished', 'Finished'],
    ['/settings/global/appearance', 'Global settings'],
    ['/settings/global/agents', 'Global settings'],
    ['/tools', null],
  ])('on %s lights %s and no project mark', (entry, lit) => {
    renderRail({}, entry)
    expect(document.querySelector('[data-slot="rail-current-bar"]')).toBeNull()
    expect(document.querySelectorAll('[data-slot="rail-project"] a[aria-current]')).toHaveLength(0)
    const current = [...document.querySelectorAll('[data-slot="rail-bottom"] a[aria-current="page"]')].map((link) => link.getAttribute('aria-label'))
    expect(current).toEqual(lit ? [lit] : [])
  })

  it('shows the workspace total on the Needs you rail link', () => {
    renderRail({ signals: new Map([['toolkit-dev', signal({ needsYou: 2 })], ['open_mercato', signal({ needsYou: 1 })]]) })
    const link = screen.getByRole('link', { name: 'Needs you' })
    expect(link.querySelector('[data-slot="count"]')?.textContent).toBe('3')
  })

  it('links Needs you, Working, Finished, and Global settings in the rail bottom group', () => {
    renderRail()
    const links = [...document.querySelectorAll('[data-slot="rail-bottom"] a')].map((link) => [link.getAttribute('aria-label'), link.getAttribute('href')])
    expect(links).toEqual([['Needs you', '/needs-you'], ['Working', '/working'], ['Finished', '/finished'], ['Global settings', '/settings/global/appearance']])
    expect(screen.getByRole('link', { name: 'Working' }).getAttribute('aria-current')).toBeNull()
  })

  it('keeps core Needs you, Working, and Finished links when plugin navigation is empty (hearsay-tools/squawk#5453)', () => {
    renderRail({ navigation: [] })
    const links = [...document.querySelectorAll('[data-slot="rail-bottom"] a')].map((link) => link.getAttribute('href'))
    expect(links).toEqual(['/needs-you', '/working', '/finished', '/settings/global/appearance'])
  })

  it('names each collapsed bottom item in a tooltip on keyboard focus, not a native title (hearsay-tools/squawk#4947)', async () => {
    // Radix positions the tooltip with a ResizeObserver, which jsdom lacks.
    vi.stubGlobal('ResizeObserver', class { observe() {}; unobserve() {}; disconnect() {} })
    // Wide enough for the expand toggle.
    setViewport(1440)
    renderRail()
    const items: [Element, string][] = [
      [screen.getByRole('button', { name: 'Expand projects' }), 'Expand projects'],
      [screen.getByRole('link', { name: 'Needs you' }), 'Needs you'],
      [screen.getByRole('link', { name: 'Working' }), 'Working'],
      [screen.getByRole('link', { name: 'Finished' }), 'Finished'],
      [screen.getByRole('link', { name: 'Global settings' }), 'Global settings'],
      [document.querySelector('[data-slot="rail-bottom"] [data-slot="theme-toggle"]')!, 'Theme: dark'],
    ]
    for (const [item, label] of items) {
      expect(item.getAttribute('title')).toBeNull()
      // The slot survives the tooltip trigger wrapping it.
      expect(item.getAttribute('data-slot')).not.toBe('tooltip-trigger')
      fireEvent.focus(item)
      expect((await screen.findByRole('tooltip')).textContent).toBe(label)
      fireEvent.blur(item)
      await waitFor(() => expect(screen.queryByRole('tooltip')).toBeNull())
    }
    // Activating the theme toggle still cycles the theme and closes its tooltip.
    const theme = items.at(-1)![0] as HTMLElement
    fireEvent.focus(theme)
    await screen.findByRole('tooltip')
    fireEvent.click(theme)
    expect(theme.getAttribute('data-theme-pref')).toBe('system')
    await waitFor(() => expect(screen.queryByRole('tooltip')).toBeNull())
    vi.unstubAllGlobals()
  })

  it('names the collapsed Add project button in the bottom group tooltip on focus, not a native title (hearsay-tools/squawk#5009)', async () => {
    vi.stubGlobal('ResizeObserver', class { observe() {}; unobserve() {}; disconnect() {} })
    renderRail()
    const add = document.querySelector('[data-origin="rail"]') as HTMLElement
    expect(add.getAttribute('aria-label')).toBe('Add project')
    expect(add.getAttribute('title')).toBeNull()
    fireEvent.focus(add)
    expect((await screen.findByRole('tooltip')).textContent).toBe('Add project')
    fireEvent.blur(add)
    await waitFor(() => expect(screen.queryByRole('tooltip')).toBeNull())
    vi.unstubAllGlobals()
  })

  it('keeps the current project and lights no bottom link on a project route', () => {
    renderRail({}, '/p/toolkit-dev/working')
    expect(within(mark('toolkit-dev')).getByRole('link').getAttribute('aria-current')).toBe('page')
    expect(document.querySelector('[data-slot="rail-current-bar"]')).not.toBeNull()
    expect(document.querySelectorAll('[data-slot="rail-bottom"] a[aria-current]')).toHaveLength(0)
  })
})

describe('ProjectRail with one registered project', () => {
  it('keeps Add project and workspace views', () => {
    renderRail({ projects: [project('toolkit-dev')] })
    expect(screen.getByRole('button', { name: 'Add project' })).toBeTruthy()
    expect(screen.getByRole('link', { name: 'Needs you' })).toBeTruthy()
    expect(screen.getByRole('link', { name: 'Working' })).toBeTruthy()
    expect(screen.getByRole('link', { name: 'Finished' })).toBeTruthy()
    expect(document.querySelectorAll('[data-slot="rail-project"]')).toHaveLength(1)
  })
})

describe('ProjectRail attention badge (hearsay-tools/squawk#4882)', () => {
  it('draws nothing for an idle project', () => {
    renderRail({ signals: new Map([['toolkit-dev', signal()]]) })
    expect(badge('toolkit-dev')).toBeNull()
    expect(dot('toolkit-dev')).toBeNull()
    expect(badge('open_mercato')).toBeNull()
  })

  it.each([
    [{ needsYou: 1, failedUnread: 3, inMotion: 2, finishedUnread: 1 }, { count: 'amber:1', dot: 'red' }],
    [{ failedUnread: 3, inMotion: 2 }, { count: 'red:3', dot: 'violet' }],
    [{ inMotion: 2, finishedUnread: 1 }, { count: 'violet:2', dot: 'green' }],
    [{ finishedUnread: 4 }, { count: 'green:4', dot: null }],
    [{ needsYou: 2, finishedUnread: 1 }, { count: 'amber:2', dot: 'green' }],
  ])('shows one counter for the most urgent state and one dot for the next: %o', (counts, expected) => {
    renderRail({ signals: new Map([['toolkit-dev', signal(counts)]]) })
    expect(badge('toolkit-dev')).toEqual(expected)
    // One counter and at most one dot: never a second pill that could touch the first.
    expect(mark('toolkit-dev').querySelectorAll('[data-slot="attention-count"]')).toHaveLength(1)
    expect(mark('toolkit-dev').querySelectorAll('[data-slot="attention-dot"]').length).toBeLessThanOrEqual(1)
  })

  it('caps the counter at 9+', () => {
    renderRail({ signals: new Map([['toolkit-dev', signal({ needsYou: 12, inMotion: 9 })]]) })
    expect(badge('toolkit-dev')).toEqual({ count: 'amber:9+', dot: 'violet' })
  })

  it('pins the counter to the top corner and the dot to the bottom corner, out of the accessibility tree', () => {
    // Their geometry and per-theme inks resolve in project-rail.e2e.ts.
    renderRail({ signals: new Map([['toolkit-dev', signal({ needsYou: 1, inMotion: 1 })]]) })
    const parts = [counter('toolkit-dev'), dot('toolkit-dev')] as HTMLElement[]
    expect(parts.map((el) => [el.className.includes('pointer-events-none'), el.getAttribute('aria-hidden')])).toEqual([[true, 'true'], [true, 'true']])
    expect(parts[0]!.className).toContain('-top-[6px]')
    expect(parts[1]!.className).toContain('-bottom-[3px]')
  })
})

describe('ProjectRail accessible name', () => {
  it('spells the signal out on the link, in the tooltip, in order', () => {
    renderRail({ signals: new Map([['toolkit-dev', signal({ needsYou: 1, failedUnread: 1, inMotion: 2, finishedUnread: 1 })]]) })
    const link = within(mark('toolkit-dev')).getByRole('link')
    expect(link.getAttribute('aria-label')).toBe('toolkit-dev · 1 needs you · 1 failed · 2 working · 1 finished')
    expect(link.getAttribute('title')).toBe(link.getAttribute('aria-label'))
  })

  it('says the activity is unknown, not idle, while the runs index has not loaded', () => {
    renderRail({ signals: null })
    expect(within(mark('toolkit-dev')).getByRole('link').getAttribute('aria-label')).toBe('toolkit-dev · activity unknown')
    expect(within(mark('open_mercato')).getByRole('link').getAttribute('title')).toBe('open_mercato · activity unknown')
    expect(document.querySelector('[data-slot^="attention-"]')).toBeNull()
  })

  it('says idle for a quiet project', () => {
    renderRail()
    expect(within(mark('toolkit-dev')).getByRole('link').getAttribute('aria-label')).toBe('toolkit-dev · idle')
    expect(within(mark('open_mercato')).getByRole('link').getAttribute('aria-label')).toBe('open_mercato · idle')
  })
})

describe('ProjectRail expand toggle (#711)', () => {
  const toggle = () => document.querySelector('[data-slot="rail-expand-toggle"]') as HTMLButtonElement | null
  const nav = () => screen.getByRole('navigation', { name: 'Projects' })

  it('defaults to collapsed, with a labelled toggle that controls the rail', () => {
    setViewport(1440)
    renderRail()
    expect(nav().getAttribute('data-expanded')).toBe('false')
    const button = toggle()!
    expect(button.getAttribute('aria-expanded')).toBe('false')
    expect(button.getAttribute('aria-label')).toBe('Expand projects')
    // The shared tooltip names it on hover and focus; no native title doubles it (hearsay-tools/squawk#4947).
    expect(button.getAttribute('title')).toBeNull()
    expect(button.getAttribute('aria-controls')).toBe(nav().id)
  })

  it('keeps the toggle and the bottom links mounted and focused across expand and collapse', async () => {
    vi.stubGlobal('ResizeObserver', class { observe() {}; unobserve() {}; disconnect() {} })
    setViewport(1440)
    renderRail()
    const button = toggle()!
    const needsYou = screen.getByRole('link', { name: 'Needs you' })
    button.focus()
    fireEvent.click(button)
    expect(nav().getAttribute('data-expanded')).toBe('true')
    // The same nodes: the tooltip wrapper does not swap the tree when the rail unfolds.
    expect(toggle()).toBe(button)
    expect(screen.getByRole('link', { name: 'Needs you' })).toBe(needsYou)
    expect(document.activeElement).toBe(button)
    // Expanded, the label is on screen, so focus shows no tooltip.
    fireEvent.focus(needsYou)
    expect(screen.queryByRole('tooltip')).toBeNull()
    // A hover while expanded must not leave a tooltip open for the collapse to show.
    fireEvent.pointerMove(needsYou, { pointerType: 'mouse' })
    fireEvent.pointerLeave(needsYou, { pointerType: 'mouse' })
    fireEvent.click(button)
    expect(toggle()).toBe(button)
    expect(document.activeElement).toBe(button)
    expect(screen.queryByRole('tooltip')).toBeNull()
  })

  it('expands to 232px and back, remembering the choice in localStorage', () => {
    setViewport(1440)
    renderRail()
    fireEvent.click(toggle()!)
    expect(nav().style.width).toBe('232px')
    expect(nav().getAttribute('data-expanded')).toBe('true')
    expect(toggle()!.getAttribute('aria-expanded')).toBe('true')
    expect(toggle()!.textContent).toBe('Collapse')
    expect(localStorage.getItem('cez-project-rail-expanded')).toBe('1')
    // The nav keeps its name when unfolded.
    expect(nav().getAttribute('aria-label')).toBe('Projects')
    fireEvent.click(toggle()!)
    expect(nav().style.width).toBe('60px')
    expect(localStorage.getItem('cez-project-rail-expanded')).toBe('0')
  })

  it.each([
    ['expanded to collapsed', 1440, 1024, '60px'],
    ['collapsed to expanded', 1024, 1440, '232px'],
  ])('keeps the New project dialog and its typed name when the rail goes %s (pre-PR review B1)', (_name, from, to, width) => {
    vi.stubGlobal('ResizeObserver', class { observe() {}; unobserve() {}; disconnect() {} })
    localStorage.setItem(PROJECT_RAIL_EXPANDED_STORAGE_KEY, '1')
    setViewport(from)
    renderRail()
    fireEvent.pointerDown(document.querySelector('[data-origin="rail"]')!, { button: 0, ctrlKey: false, pointerType: 'mouse' })
    fireEvent.click(screen.getByRole('menuitem', { name: 'New project…' }))
    const input = within(screen.getByRole('dialog', { name: 'New project' })).getByLabelText('Project name') as HTMLInputElement
    fireEvent.change(input, { target: { value: 'billing-api' } })
    act(() => {
      setViewport(to)
      window.dispatchEvent(new Event('resize'))
    })
    expect(nav().style.width).toBe(width)
    const after = within(screen.getByRole('dialog', { name: 'New project' })).getByLabelText('Project name') as HTMLInputElement
    expect(after).toBe(input)
    expect(after.value).toBe('billing-api')
    vi.unstubAllGlobals()
  })

  it('opens expanded after a reload when that was the stored choice', () => {
    setViewport(1440)
    localStorage.setItem('cez-project-rail-expanded', '1')
    renderRail()
    expect(nav().style.width).toBe('232px')
  })

  it('collapses and hides the toggle when main would drop under 640px, and restores on widening', () => {
    localStorage.setItem('cez-project-rail-expanded', '1')
    setViewport(1024)
    renderRail()
    expect(nav().style.width).toBe('60px')
    expect(toggle()).toBeNull()
    // The stored choice is kept for the wider window.
    expect(localStorage.getItem('cez-project-rail-expanded')).toBe('1')
    act(() => {
      setViewport(1440)
      window.dispatchEvent(new Event('resize'))
    })
    expect(nav().style.width).toBe('232px')
    expect(toggle()!.getAttribute('aria-expanded')).toBe('true')
  })

  it('does not animate the width under reduced motion', () => {
    setViewport(1440)
    renderRail()
    // Tailwind compiles `motion-reduce:` into a prefers-reduced-motion query, so this class is
    // the whole proof (Accessibility rules in styles/accessibility.css).
    expect(nav().className).toContain('motion-reduce:transition-none')
  })
})

// #1255: the rail mounts once the registry answers, after the health-gated sidebar footer. Until
// then the placeholder holds the rail's column, so nothing in the sidebar moves under a pointer.
describe('ProjectRailPlaceholder', () => {
  const placeholder = () => document.querySelector('[data-slot="project-rail-placeholder"]') as HTMLElement

  it('holds the collapsed rail width, hidden from assistive tech', () => {
    setViewport(1440)
    render(<ProjectRailPlaceholder />)
    expect(placeholder().style.width).toBe('60px')
    expect(placeholder().getAttribute('aria-hidden')).toBe('true')
  })

  it('holds the expanded width when that is the stored choice and the window has room', () => {
    setViewport(1440)
    localStorage.setItem(PROJECT_RAIL_EXPANDED_STORAGE_KEY, '1')
    render(<ProjectRailPlaceholder />)
    expect(placeholder().style.width).toBe('232px')
  })

  it('holds the collapsed width when the window is too narrow to expand, as the rail does', () => {
    setViewport(1024)
    localStorage.setItem(PROJECT_RAIL_EXPANDED_STORAGE_KEY, '1')
    render(<ProjectRailPlaceholder />)
    expect(placeholder().style.width).toBe('60px')
  })
})

describe('ProjectRail expanded rows (#711)', () => {
  function renderExpanded(props: Partial<ProjectRailProps> = {}, entry?: string) {
    setViewport(1440)
    localStorage.setItem('cez-project-rail-expanded', '1')
    return renderRail(props, entry)
  }
  const row = (id: string) => within(mark(id)).getByRole('link')

  it('shows the mark with its badge, the full name, and at most two state words in priority order', () => {
    renderExpanded({ signals: new Map([['toolkit-dev', signal({ needsYou: 1, failedUnread: 1, inMotion: 2, finishedUnread: 1 })]]) })
    const link = row('toolkit-dev')
    expect(link.querySelector('[data-slot="rail-project-name"]')?.textContent).toBe('toolkit-dev')
    expect(link.querySelector('[data-slot="attention-count"]')?.getAttribute('data-signal-tone')).toBe('amber')
    expect(link.querySelector('[data-slot="attention-dot"]')?.getAttribute('data-signal-tone')).toBe('red')
    const words = [...link.querySelectorAll('[data-tone]')].map((el) => `${el.getAttribute('data-tone')}:${el.textContent}`)
    expect(words).toEqual(['amber:1 needs you', 'red:1 failed'])
    // The accessible name keeps all four; no tooltip, since the words are on screen.
    expect(link.getAttribute('aria-label')).toBe('toolkit-dev · 1 needs you · 1 failed · 2 working · 1 finished')
    expect(link.getAttribute('title')).toBeNull()
  })

  it('marks only the current expanded row as current', () => {
    // Name and state-word contrast on default, hovered and selected rows: project-rail.e2e.ts.
    renderExpanded()
    const current = row('toolkit-dev')
    const other = row('open_mercato')
    expect(current.getAttribute('aria-current')).toBe('page')
    expect(other.getAttribute('aria-current')).toBeNull()
    expect(other.querySelector('[data-slot="rail-project-state"]')?.textContent).toBe('idle')
  })

  it('shows the identity, a labelled Add project and the labelled bottom rows', () => {
    renderExpanded()
    const rail = screen.getByRole('navigation', { name: 'Projects' })
    expect(within(rail).getByText(`Squawk`)).toBeTruthy()
    expect(within(rail).getByText('v0.15.0')).toBeTruthy()
    expect(within(rail).getByRole('button', { name: 'Add project' }).textContent).toBe('Add project')
    expect(within(rail).getByRole('link', { name: 'Needs you' }).textContent).toBe('Needs you')
    expect(within(rail).getByRole('link', { name: 'Working' }).textContent).toBe('Working')
    expect(within(rail).getByRole('link', { name: 'Finished' }).textContent).toBe('Finished')
    expect(within(rail).getByRole('link', { name: 'Global settings' }).textContent).toBe('Global settings')
    expect(within(rail).getByRole('button', { name: /^Theme:/ }).textContent).toMatch(/System|Light|Dark/)
    expect(within(rail).getByRole('button', { name: 'Collapse projects' }).textContent).toBe('Collapse')
  })
})

describe('ProjectRail remembered pages', () => {
  const target = (id: string) => ({
    href: id === 'open_mercato' ? '/p/open_mercato/git/branches?q=x#h' : `/p/${id}/`,
    verify: false,
  })

  it('links every mark to the resolved target, collapsed and expanded', () => {
    renderRail({ projectTarget: target })
    const href = (id: string) => mark(id).querySelector('a')?.getAttribute('href')
    expect(href('open_mercato')).toBe('/p/open_mercato/git/branches?q=x#h')
    expect(href('toolkit-dev')).toBe('/p/toolkit-dev/')

    localStorage.setItem('cez-project-rail-expanded', '1')
    setViewport(1600)
    cleanup()
    renderRail({ projectTarget: target })
    expect(document.querySelector('[data-slot="project-rail"]')?.getAttribute('data-expanded')).toBe('true')
    expect(href('open_mercato')).toBe('/p/open_mercato/git/branches?q=x#h')
  })

  it('hands a plain click on an entity page to the resolver, but not a new-tab click', () => {
    const onSwitchProject = vi.fn()
    renderRail({
      projectTarget: (id) => ({ href: `/p/${id}/tasks/run-1`, verify: true }),
      onSwitchProject,
    })
    const link = mark('open_mercato').querySelector('a') as HTMLElement

    fireEvent.click(link, { ctrlKey: true })
    expect(onSwitchProject).not.toHaveBeenCalled()

    fireEvent.click(link)
    expect(onSwitchProject).toHaveBeenCalledWith('open_mercato')
  })

  it('the expanded rail hands an entity click to the resolver as well', () => {
    localStorage.setItem('cez-project-rail-expanded', '1')
    setViewport(1600)
    const onSwitchProject = vi.fn()
    renderRail({ projectTarget: (id) => ({ href: `/p/${id}/tasks/run-1`, verify: true }), onSwitchProject })
    expect(document.querySelector('[data-slot="project-rail"]')?.getAttribute('data-expanded')).toBe('true')
    const link = mark('open_mercato').querySelector('a') as HTMLElement

    fireEvent.click(link, { metaKey: true })
    expect(onSwitchProject).not.toHaveBeenCalled()
    fireEvent.click(link)
    expect(onSwitchProject).toHaveBeenCalledWith('open_mercato')
  })

  it('keeps the home link when no resolver is given', () => {
    renderRail()
    expect(mark('open_mercato').querySelector('a')?.getAttribute('href')).toBe('/p/open_mercato/needs-you')
  })
})

/**
 * Reordering (hearsay-tools/cezarion#438, port of open-mercato/cezar#952). The merge rule is
 * table-tested in `lib/project-order.test.ts` and the write in `lib/use-project-order.test.tsx`;
 * here: the affordances, the keyboard path through dnd-kit, and the click guard a link needs.
 */
describe('ProjectRail reorder', () => {
  const three = [project('alpha'), project('beta'), project('gamma')]
  const order = () => [...document.querySelectorAll('[data-slot="rail-project"]')].map((el) => el.getAttribute('data-project-id'))
  const grip = (id: string) => mark(id).querySelector('[data-slot="rail-project-grip"]') as HTMLButtonElement | null
  const link = (id: string) => mark(id).querySelector('a') as HTMLAnchorElement

  /** jsdom lays nothing out, and dnd-kit's keyboard path moves by measured rects: give each row
   *  the 52px slot it has in the real rail. */
  function layOutRows() {
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      const row = this.closest('[data-slot="rail-project"]')
      const index = row ? order().indexOf(row.getAttribute('data-project-id')) : -1
      const top = index === -1 ? 0 : index * 52
      const height = index === -1 ? 0 : 52
      return { x: 0, y: top, top, left: 0, right: 60, bottom: top + height, width: 60, height, toJSON: () => ({}) } as DOMRect
    })
  }
  afterEach(() => vi.restoreAllMocks())

  /** One key, then one macrotask: dnd-kit's keyboard sensor attaches its keydown listener in a
   *  `setTimeout` after the lift, so a key fired straight after Space would land before it. */
  async function press(element: HTMLElement, code: string) {
    await act(async () => {
      fireEvent.keyDown(element, { code, key: code === 'Space' ? ' ' : code })
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
  }

  it('keeps order, links and focus when ui-state arrives before the sortable chunk', async () => {
    let loadChunk!: () => void
    sortableChunk.pending = new Promise<void>((resolve) => { loadChunk = resolve })
    const projects = [project('gamma'), project('alpha'), project('beta')]
    const onReorder = vi.fn()
    const { rerender } = renderRail({ projects, canReorder: false, onReorder })
    link('gamma').focus()
    rerender(
      <ThemeProvider>
        <MemoryRouter initialEntries={['/p/toolkit-dev/']}>
          <ProjectRail projects={projects} signals={new Map()} version="0.15.0" canReorder onReorder={onReorder} />
        </MemoryRouter>
      </ThemeProvider>,
    )
    // The chunk is still pending: the new fallback must already hold keyboard focus.
    try {
      expect(order()).toEqual(['gamma', 'alpha', 'beta'])
      expect(link('gamma').getAttribute('href')).toBe('/p/gamma/needs-you')
      expect(link('gamma').getAttribute('aria-describedby')).toBeNull()
      expect(document.activeElement).toBe(link('gamma'))
    } finally { loadChunk() }
    await waitFor(() => expect(link('gamma').getAttribute('aria-describedby')).toBeTruthy())
    expect(document.activeElement).toBe(link('gamma'))
    expect(order()).toEqual(['gamma', 'alpha', 'beta'])
  })

  it.each([false, true])('keeps project-link focus when ui-state enables sorting (expanded=%s)', async (expanded) => {
    setViewport(1600)
    if (expanded) localStorage.setItem(PROJECT_RAIL_EXPANDED_STORAGE_KEY, '1')
    const onReorder = vi.fn()
    const { rerender } = renderRail({ projects: three, canReorder: false, onReorder })
    link('beta').focus()
    rerender(
      <ThemeProvider>
        <MemoryRouter initialEntries={['/p/toolkit-dev/']}>
          <ProjectRail projects={three} signals={new Map()} version="0.15.0" canReorder onReorder={onReorder} />
        </MemoryRouter>
      </ThemeProvider>,
    )
    await waitFor(() => expect(link('alpha').getAttribute('aria-describedby') ?? grip('alpha')?.getAttribute('aria-describedby')).toBeTruthy())
    expect(document.activeElement).toBe(link('beta'))
  })

  it('offers no reorder until the ui-state has loaded, without a writer, or with one project', () => {
    setViewport(1600)
    localStorage.setItem(PROJECT_RAIL_EXPANDED_STORAGE_KEY, '1')
    renderRail({ projects: three, canReorder: false, onReorder: () => {} })
    expect(grip('alpha')).toBeNull()
    expect(link('alpha').hasAttribute('aria-describedby')).toBe(false)
    cleanup()
    renderRail({ projects: three, canReorder: true })
    expect(grip('alpha')).toBeNull()
    cleanup()
    renderRail({ projects: [project('alpha')], canReorder: true, onReorder: () => {} })
    expect(grip('alpha')).toBeNull()
  })

  it('gives every expanded row a labelled grip button that says where it is', async () => {
    setViewport(1600)
    localStorage.setItem(PROJECT_RAIL_EXPANDED_STORAGE_KEY, '1')
    renderRail({ projects: three, canReorder: true, onReorder: () => {} })
    await waitFor(() => expect(link('alpha').getAttribute('aria-describedby') ?? grip('alpha')?.getAttribute('aria-describedby')).toBeTruthy())
    expect(screen.getByRole('navigation', { name: 'Projects' }).getAttribute('data-expanded')).toBe('true')
    expect(screen.getByRole('button', { name: 'Reorder alpha, position 1 of 3' })).toBe(grip('alpha'))
    expect(grip('gamma')?.getAttribute('aria-label')).toBe('Reorder gamma, position 3 of 3')
    // A sibling of the link, never inside it: a button in a link is invalid.
    expect(link('alpha').contains(grip('alpha'))).toBe(false)
  })

  it('keeps a collapsed mark a link, with the reorder instructions attached', async () => {
    renderRail({ projects: three, canReorder: true, onReorder: () => {} })
    await waitFor(() => expect(link('alpha').getAttribute('aria-describedby') ?? grip('alpha')?.getAttribute('aria-describedby')).toBeTruthy())
    expect(screen.getByRole('navigation', { name: 'Projects' }).getAttribute('data-expanded')).toBe('false')
    expect(grip('alpha')).toBeNull()
    expect(link('alpha').getAttribute('role')).toBeNull()
    const described = document.getElementById(link('alpha').getAttribute('aria-describedby') ?? '')
    expect(described?.textContent).toContain('press Space to pick this project up')
  })

  it.each([
    ['collapsed', false],
    ['expanded', true],
  ])('reorders from the keyboard when %s: Space, arrow, Space', async (_state, expanded) => {
    if (expanded) {
      setViewport(1600)
      localStorage.setItem(PROJECT_RAIL_EXPANDED_STORAGE_KEY, '1')
    }
    const onReorder = vi.fn()
    renderRail({ projects: three, canReorder: true, onReorder })
    await waitFor(() => expect(link('alpha').getAttribute('aria-describedby') ?? grip('alpha')?.getAttribute('aria-describedby')).toBeTruthy())
    layOutRows()
    const activator = expanded ? grip('alpha')! : link('alpha')
    activator.focus()

    await press(activator, 'Space')
    await press(activator, 'ArrowDown')
    await press(activator, 'Space')

    expect(onReorder).toHaveBeenCalledTimes(1)
    expect(onReorder).toHaveBeenCalledWith(['beta', 'alpha', 'gamma'])
  })

  it('shows the dropped order at once, before the store answers, then follows the store again', async () => {
    // The store's new order reaches the rail a macrotask after the drop (TanStack Query notifies
    // on `setTimeout(0)`), and dnd-kit clears the drag transform in the drop's own render. Without
    // a local order the rail paints the OLD order for that frame and the row visibly snaps back.
    const onReorder = vi.fn()
    const { rerender } = renderRail({ projects: three, canReorder: true, onReorder })
    await waitFor(() => expect(link('alpha').getAttribute('aria-describedby') ?? grip('alpha')?.getAttribute('aria-describedby')).toBeTruthy())
    layOutRows()
    link('alpha').focus()

    await press(link('alpha'), 'Space')
    await press(link('alpha'), 'ArrowDown')
    act(() => {
      fireEvent.keyDown(link('alpha'), { code: 'Space', key: ' ' })
    })

    expect(onReorder).toHaveBeenCalledWith(['beta', 'alpha', 'gamma'])
    expect(order()).toEqual(['beta', 'alpha', 'gamma'])

    // A write that failed hands back the old order as a NEW array: the store wins.
    rerender(
      <ThemeProvider>
        <MemoryRouter initialEntries={['/p/toolkit-dev/']}>
          <ProjectRail projects={[...three]} signals={new Map()} version="0.15.0" canReorder onReorder={onReorder} />
        </MemoryRouter>
      </ThemeProvider>,
    )
    expect(order()).toEqual(['alpha', 'beta', 'gamma'])
  })

  it('does not lift a collapsed mark on Enter, so the link still navigates', async () => {
    const onReorder = vi.fn()
    renderRail({ projects: three, canReorder: true, onReorder })
    await waitFor(() => expect(link('alpha').getAttribute('aria-describedby') ?? grip('alpha')?.getAttribute('aria-describedby')).toBeTruthy())
    layOutRows()
    link('alpha').focus()
    await press(link('alpha'), 'Enter')
    await press(link('alpha'), 'ArrowDown')
    // Enter lifted nothing, so the arrow moved nothing and nothing was announced.
    expect(onReorder).not.toHaveBeenCalled()
    expect(mark('alpha').hasAttribute('data-dragging')).toBe(false)
  })

  it('lifts a collapsed mark by touch on a long press, and leaves a finger swipe to the browser', async () => {
    const onReorder = vi.fn()
    renderRail({ projects: three, canReorder: true, onReorder })
    await waitFor(() => expect(link('alpha').getAttribute('aria-describedby') ?? grip('alpha')?.getAttribute('aria-describedby')).toBeTruthy())
    layOutRows()
    const target = link('alpha')
    const touch = (y: number) => ({ touches: [{ clientX: 30, clientY: y }], changedTouches: [{ clientX: 30, clientY: y }] })
    const finger = { pointerType: 'touch', clientX: 30, clientY: 26, button: 0, isPrimary: true }

    // A swipe: the pointer sensor steps aside for a finger, so a quick move lifts nothing and the
    // browser is free to scroll the rail.
    await act(async () => {
      fireEvent.pointerDown(target, finger)
      fireEvent.touchStart(target, touch(26))
    })
    await act(async () => {
      fireEvent.pointerMove(target, { ...finger, clientY: 80 })
      fireEvent.touchMove(target, touch(80))
    })
    expect(mark('alpha').hasAttribute('data-dragging')).toBe(false)
    await act(async () => { fireEvent.touchEnd(target, touch(80)) })

    // A long press lifts it, and the finger carries it one row down.
    vi.useFakeTimers()
    act(() => {
      fireEvent.pointerDown(target, finger)
      fireEvent.touchStart(target, touch(26))
    })
    act(() => vi.advanceTimersByTime(300))
    vi.useRealTimers()
    expect(mark('alpha').hasAttribute('data-dragging')).toBe(true)
    await act(async () => { fireEvent.touchMove(target, touch(60)) })
    await act(async () => { fireEvent.touchMove(target, touch(80)) })
    await act(async () => { fireEvent.touchEnd(target, touch(80)) })
    expect(onReorder).toHaveBeenCalledWith(['beta', 'alpha', 'gamma'])
  })

  it('cancels the click that ends a pointer drag, so the link does not load a page', async () => {
    const onReorder = vi.fn()
    renderRail({ projects: three, canReorder: true, onReorder })
    await waitFor(() => expect(link('alpha').getAttribute('aria-describedby') ?? grip('alpha')?.getAttribute('aria-describedby')).toBeTruthy())
    layOutRows()
    const target = link('alpha')

    await act(async () => {
      fireEvent.pointerDown(target, { clientX: 30, clientY: 26, button: 0, isPrimary: true })
    })
    // dnd-kit's pointer sensor listens on the event TARGET (pointer-capture style), not document.
    await act(async () => { fireEvent.pointerMove(target, { clientX: 30, clientY: 60 }) })
    await act(async () => { fireEvent.pointerMove(target, { clientX: 30, clientY: 80 }) })
    // A browser dispatches the trailing click in the same task as the pointerup, so both go in
    // one synchronous block: no timer may run between them.
    vi.useFakeTimers()
    const afterDrag = new MouseEvent('click', { bubbles: true, cancelable: true })
    act(() => {
      fireEvent.pointerUp(target, { clientX: 30, clientY: 80 })
      target.dispatchEvent(afterDrag)
    })
    expect(afterDrag.defaultPrevented).toBe(true)
    expect(onReorder).toHaveBeenCalledWith(['beta', 'alpha', 'gamma'])

    // The guard is released one tick later: a click elsewhere is no longer cancelled.
    act(() => vi.advanceTimersByTime(0))
    vi.useRealTimers()
    const later = new MouseEvent('click', { bubbles: true, cancelable: true })
    document.body.dispatchEvent(later)
    expect(later.defaultPrevented).toBe(false)
  })
})
