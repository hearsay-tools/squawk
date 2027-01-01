import { createContext, useContext, useMemo, type ContextType, type ReactNode } from 'react'
import { matchPath, parsePath, UNSAFE_NavigationContext, useLocation, type Location, type NavigateOptions, type To } from 'react-router'

import { useHealth, useProjects } from '@/api/queries'
import { useRootHostsDirectory } from '@/api/hosts'
import { isHostPrefixed } from '@/lib/host-context'
import { HOSTS_DRAFT, defaultNewTaskProject } from '@/lib/default-new-task-project'
import { isOverlayOpen } from '@/lib/bare-keys'
import { focusNewTaskPrompt } from '@/lib/new-task-content'
import { isSameItem, newTaskItemOf, type NewTaskItem } from '@/lib/new-task-item'
import { pathnameProjectId } from '@/lib/project-router'
import { useMediaQuery } from '@/lib/use-media-query'
import { migrateLegacyBootDraft } from '@/routes/new-task-draft'
import { moveOldItemChoice } from '@/routes/new-task-item-draft'

/**
 * The New task panel, beside the page (`.ai/specs/2026-12-27-hangar-intake-new-task.md` §7).
 *
 * THE RULE, for every navigation of the app (link, `navigate`, search params):
 *  - A push to `/new` without a query, for the project that New task uses on this page, opens the
 *    panel. On `/new`, or with the panel open, it puts the focus in the prompt. A panel that shows the
 *    draft of an item goes to the general draft.
 *  - `open` shows the draft of an item, or the general one. With the panel open it changes the entry:
 *    Back closes the panel, and an entry before a change of the page has the item it had.
 *  - A push or replace to a page of the panel's project, or to a page without a project, keeps the
 *    panel. Any other target, and `/new` itself, goes without it.
 *  - A replace, such as a filter, changes the entry that opened the panel. Close then goes back and
 *    puts the present address there: the page is one step of the history, as without a panel.
 *  - Every other navigation is unchanged: `/new` of another project, `/new?skill=…`, a replace.
 *
 * WHY HERE. The history entry is the only owner of "the panel is open": Back, Forward and a reload
 * then need no code. The state must reach every new entry, and calls come from `Link`, `navigate`,
 * `setSearchParams` and from modules that import react-router themselves. They all end in the
 * router's navigator, so this wraps that one object.
 */

const STATE_KEY = 'newTaskPanel'

/** How long a close waits for its step back in the history. */
const STEP_BACK_MS = 500

/** What an entry says of the panel. */
interface PanelState {
  /** The project of the open panel. Absent while it is closed. */
  project?: string
  /** The issue or pull request of the open draft. Absent for the general draft. */
  item?: NewTaskItem
  /** The panel opened with this entry, so Back removes the panel and nothing else. */
  opened?: boolean
  /** The key of the page's own entry, when opening or closing the panel made this one. A replace
   *  gives the page a new key, as it does without a panel. */
  page?: string
  /** The page replaced the entry after the panel opened with it. */
  replaced?: boolean
}

type Navigation = NonNullable<ContextType<typeof UNSAFE_NavigationContext>>
type Navigator = Navigation['navigator']
type Method = 'push' | 'replace'

const record = (state: unknown): Record<string, unknown> => typeof state === 'object' && state !== null ? { ...state } : {}

const panelState = (location: Pick<Location, 'state'>) => record(record(location.state)[STATE_KEY]) as PanelState

/** The project of the panel of a history entry, or null. */
const panelProject = (location: Pick<Location, 'state'>): string | null => panelState(location).project ?? null

/** The key of the page's history entry. Opening and closing the panel does not change it, so what a
 *  page restores for its entry stays as it is. */
export const pageEntryKey = (location: Location): string => panelState(location).page ?? location.key

const withPanel = (state: unknown, panel: PanelState) => ({ ...record(state), [STATE_KEY]: panel })

const address = ({ pathname, search, hash }: Location) => ({ pathname, search, hash })

interface Place {
  /** With the address of the host. */
  full: string
  pathname: string
  search: string
  project: string | null
  newTask: boolean
}

export class NewTaskPanelNavigation {
  /** Where the focus was when the panel opened. */
  opener: Element | null = null
  /** What the registry says now. Undefined while nobody named the boot project. */
  bootProject: string | null | undefined = undefined
  defaultProject: string | null = null
  /** A close that goes one entry back lands later. What comes before it lands waits here. */
  private waiting: (() => void)[] | null = null
  readonly navigator: Navigator

  constructor(private readonly basename: string, private readonly history: Navigator) {
    // The rest of the navigator (`go`, `createHref`, `location`) stays that of the router.
    this.navigator = Object.assign(Object.create(history) as Navigator, {
      push: (to: To, state?: unknown, options?: NavigateOptions) => this.afterClose(() => this.navigate('push', to, state, options)),
      replace: (to: To, state?: unknown, options?: NavigateOptions) => this.afterClose(() => this.navigate('replace', to, state, options)),
      go: (delta: number) => this.afterClose(() => this.history.go(delta)),
    })
  }

  /** Show the draft of an item, or the general draft of the project. */
  open(project: string, item: NewTaskItem | null): void {
    this.afterClose(() => {
      const here = this.here()
      const page = this.place(here)
      const panel = panelState(here)
      if (!document.activeElement?.closest('[data-slot="new-task-panel"]')) this.opener = document.activeElement
      if (page.newTask || (page.project !== null && !this.same(page.project, project))) return this.openElsewhere(project, item)
      if (panel.project === undefined) return this.openBeside(here, project, item)
      if (this.same(panel.project, project) && isSameItem(newTaskItemOf(panel.item), item)) return focusNewTaskPrompt()
      const { item: _, ...rest } = panel
      this.history.replace(address(here), withPanel(here.state, { ...rest, project, page: pageEntryKey(here), ...(item ? { item } : {}) }))
    })
  }

  private openBeside(here: Location, project: string, item: NewTaskItem | null): void {
    this.history.push(address(here), withPanel(here.state, { project, ...(item ? { item } : {}), opened: true, page: pageEntryKey(here) }))
  }

  /** The present page can have no panel for this project: go to the page of the item, or to the full form. */
  private openElsewhere(project: string, item: NewTaskItem | null): void {
    if (item === null) return this.openPage(project)
    const page = `${this.projectPath(project)}/github/${item.kind === 'pr' ? 'prs' : 'issues'}/${item.number}`
    this.history.push(page, withPanel(null, { project, item }))
  }

  /** Close the panel. With a draft, only the panel that shows that draft. */
  close(draft?: { project: string; item: NewTaskItem | null }): void {
    this.afterClose(() => {
      const here = this.here()
      const { project: open, item = null } = panelState(here)
      if (open === undefined || (draft && !(this.same(draft.project, open) && isSameItem(draft.item, item)))) return
      if (!panelState(here).opened) {
        this.withoutPanel(here)
        return
      }
      const waiting: (() => void)[] = this.waiting = []
      const landed = () => {
        if (this.waiting !== waiting) return
        // The entry before it is still as it was.
        if (panelState(here).replaced) this.withoutPanel(here)
        this.closed(waiting)
      }
      window.addEventListener('popstate', landed, { once: true })
      this.history.go(-1)
      // A memory history has moved already.
      if (this.here().key !== here.key) return landed()
      // The browser can drop the step. No link of the app may wait for it without an end.
      setTimeout(() => {
        if (this.waiting !== waiting) return
        this.withoutPanel(this.here())
        this.closed(waiting)
      }, STEP_BACK_MS)
    })
  }

  /** Is this form still at the present entry? The page shows an entry that the user left until the next one has loaded. */
  shows(surface: 'page' | 'panel', project: string | null, item: NewTaskItem | null): boolean {
    const here = this.here()
    if (surface === 'page') {
      const at = this.place(here)
      return at.newTask && (at.project === null || project === null || this.same(at.project, project))
    }
    const { project: open, item: shown } = panelState(here)
    return this.waiting === null && open !== undefined && project !== null && this.same(open, project) && isSameItem(newTaskItemOf(shown), item)
  }

  /** Does this link to New task leave the page? It does where nobody names the project of the panel. */
  leavesPage(to: To): boolean {
    const target = this.place(to)
    return target.search !== '' || this.newTask(target, panelProject(this.here())) === null
  }

  /** Leave for the full page of another project: the picker of the form names it. */
  openPage(project: string): void {
    this.afterClose(() => this.history.push(`${this.projectPath(project)}/new`))
  }

  private projectPath(project: string): string {
    return `${this.basename === '/' ? '' : this.basename}/p/${encodeURIComponent(project)}`
  }

  private withoutPanel(here: Location): void {
    if (panelProject(here) !== null) this.history.replace(address(here), withPanel(here.state, { page: pageEntryKey(here) }))
  }

  private closed(waiting: (() => void)[]): void {
    if (this.waiting !== waiting) return
    this.waiting = null
    for (const run of waiting) run()
  }

  private afterClose(run: () => void): void {
    if (this.waiting) this.waiting.push(run)
    else run()
  }

  /** The present entry. The rendered location can be older: the router renders in a transition. */
  private here(): Location {
    return (this.history as unknown as { location: Location }).location
  }

  private place(to: To): Place {
    const { pathname, search = '' } = typeof to === 'string' ? parsePath(to) : to
    const full = pathname ?? this.here().pathname
    const inApp = this.basename !== '/' && full.startsWith(this.basename) ? full.slice(this.basename.length) || '/' : full
    return {
      full, pathname: inApp, search,
      project: pathnameProjectId(inApp),
      newTask: ['/new', '/p/:projectId/new'].some((path) => matchPath(path, inApp) !== null),
    }
  }

  /** `default` is the address of the boot project while the registry loads. */
  private same(a: string, b: string): boolean {
    const id = (project: string) => project === 'default' ? this.bootProject ?? project : project
    return id(a) === id(b)
  }

  /** What a plain New task does here, or null when it is an ordinary navigation. */
  private newTask(target: Place, panel: string | null): 'focus' | { open: string } | null {
    const here = this.place(this.here())
    const project = here.project ?? this.defaultProject
    if (project === null) return null
    const wanted = target.project ?? project
    if (wanted === 'default' && this.bootProject === null) return null
    if (panel !== null && (this.same(wanted, panel) || this.same(wanted, project))) return 'focus'
    if (!this.same(wanted, project)) return null
    if (!here.newTask) return { open: wanted }
    return here.search === '' ? 'focus' : null
  }

  private navigate(method: Method, to: To, state: unknown, options: NavigateOptions | undefined): void {
    const here = this.here()
    const panel = panelProject(here)
    const target = this.place(to)
    if (target.newTask && target.search === '') {
      const act = this.newTask(target, panel)
      // A link to the open page is a replace. A redirect is one too, and goes on.
      const plain = method === 'push' || (here.pathname === target.full && here.search === '')
      if (act === 'focus' && plain) return panel === null ? focusNewTaskPrompt() : this.open(panel, null)
      if (act !== null && act !== 'focus' && method === 'push') return this.open(act.open, null)
    }
    const keeps = panel !== null && !target.newTask && (target.project === null || this.same(target.project, panel))
    const { item, opened } = panelState(here)
    const next = { ...(panel === null ? {} : { project: panel }), ...(item ? { item } : {}), ...(method === 'replace' && opened ? { opened, replaced: true } : {}) }
    this.history[method](to, keeps ? withPanel(state, next) : state, options)
  }
}

const PanelContext = createContext<NewTaskPanelNavigation | null>(null)
const BootProjectContext = createContext<string | null | undefined>(undefined)

/** Below the router and above everything that navigates. */
export function NewTaskPanelRouter({ children }: { children: ReactNode }) {
  const navigation = useContext(UNSAFE_NavigationContext)
  const registry = useProjects().data
  const health = useHealth().data
  // The first of the two that answers. The registry can fail and load again: the name must not go then.
  const bootProject = registry ? registry.bootProject : health?.bootProject
  const panel = useMemo(() => new NewTaskPanelNavigation(navigation.basename, navigation.navigator), [navigation])
  // Before any form reads its draft, on every page.
  migrateLegacyBootDraft(bootProject)
  if (registry) moveOldItemChoice(registry.projects.map(({ id }) => id))
  panel.bootProject = bootProject
  const { hasHosts } = useRootHostsDirectory(isHostPrefixed())
  panel.defaultProject = defaultNewTaskProject(registry) ?? (hasHosts && registry ? HOSTS_DRAFT : null)
  const value = useMemo(() => ({ ...navigation, navigator: panel.navigator }), [navigation, panel])
  return (
    <PanelContext.Provider value={panel}>
      <BootProjectContext.Provider value={bootProject}>
        <UNSAFE_NavigationContext.Provider value={value}>{children}</UNSAFE_NavigationContext.Provider>
      </BootProjectContext.Provider>
    </PanelContext.Provider>
  )
}

/** The project of the open panel, or null while it is closed. `default` only while nobody named the
 *  boot project: a form for `default` would keep its content where no later form looks. */
export function useNewTaskPanelProject(): string | null {
  const project = panelProject(useLocation())
  const bootProject = useContext(BootProjectContext)
  return project === 'default' && bootProject !== undefined ? bootProject : project
}

/** The item of the open panel, or null for the general draft. */
export function useNewTaskPanelItem(): NewTaskItem | null {
  return newTaskItemOf(panelState(useLocation()).item)
}

/** Would the panel open behind a dialog or a menu? Not counted: the panel itself, which takes the
 *  focus, and the command palette, which closes first. */
export const isNewTaskPanelCovered = (): boolean => isOverlayOpen(
  document,
  document.querySelector('[data-slot="new-task-panel"]'),
  document.querySelector('[data-slot="dialog-content"]:has([cmdk-root])'),
)

/** From this window width the panel stands beside the page, and the page stays in use. */
const BESIDE_MIN_WIDTH = 1280
const PANEL_WIDTH = 640

export function useNewTaskPanelBeside(): boolean {
  return useMediaQuery(`(min-width: ${BESIDE_MIN_WIDTH}px)`, true)
}

/** Is the page behind the panel, out of use? */
export function useNewTaskPanelCovers(): boolean {
  const beside = useNewTaskPanelBeside()
  return useNewTaskPanelProject() !== null && !beside
}

/** Is the window `minWidth` wide for the page? An open panel beside the page takes its part. */
export function usePageMinWidth(minWidth: number, fallback: boolean): boolean {
  const open = useNewTaskPanelProject() !== null
  return useMediaQuery(`(min-width: ${open ? Math.max(minWidth + PANEL_WIDTH, BESIDE_MIN_WIDTH) : minWidth}px)`, fallback)
}

/** How to close the panel. Null outside the app, such as in the test of one page. */
export function useNewTaskPanelNavigation(): NewTaskPanelNavigation | null {
  return useContext(PanelContext)
}

export function usePageEntryKey(): string {
  return pageEntryKey(useLocation())
}

/** The way back from the page. An entry that only opened the panel is a step of the panel. */
export function usePageHistory(): { steps: 1 | 2; isFirst: () => boolean } {
  const location = useLocation()
  const steps = panelState(location).opened ? 2 : 1
  return {
    steps,
    // A bookmark, a new tab, or a boot alias the project redirect replaced (its key is no longer
    // 'default', but the router's index stays 0).
    isFirst: () => pageEntryKey(location) === 'default' || (window.history.state as { idx?: unknown } | null)?.idx === steps - 1,
  }
}
