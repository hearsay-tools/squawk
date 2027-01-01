import { FocusScope } from 'radix-ui/internal'
import { useCallback, useEffect, useLayoutEffect, useRef, type ComponentType, type RefObject } from 'react'

import { useRootHostsDirectory } from '@/api/hosts'
import { isHostPrefixed } from '@/lib/host-context'
import { HOSTS_DRAFT } from '@/lib/default-new-task-project'
import { useHealth, useProjects } from '@/api/queries'
import { BesideProjectScope } from '@/api/project-scope-context'
import { Button } from '@/components/ui/button'
import { isOverlayOpen } from '@/lib/bare-keys'
import { useKeyboardInsetVar } from '@/lib/keyboard-inset'
import { useNewTaskPanelBeside, useNewTaskPanelItem, useNewTaskPanelNavigation, useNewTaskPanelProject } from '@/lib/new-task-panel'
import { itemName, newTaskDraftId, type NewTaskItem } from '@/lib/new-task-item'

export type NewTaskPanelFormProps = { projectId: string; item: NewTaskItem | null; onPickProject: (projectId: string) => void }

interface NewTaskPanelProps {
  form: ComponentType<NewTaskPanelFormProps>
  /** Takes the focus on close when the control that opened the panel is gone. */
  main: RefObject<HTMLElement | null>
  /** The page is of no project, so the panel names the one it starts in. */
  allProjects: boolean
}

/** The New task form beside the page (`.ai/specs/2026-12-27-hangar-intake-new-task.md` §7). The
 *  history entry says whether it is open: lib/new-task-panel.tsx. */
export function NewTaskPanel(props: NewTaskPanelProps) {
  const project = useNewTaskPanelProject()
  const item = useNewTaskPanelItem()
  const navigation = useNewTaskPanelNavigation()
  const heldFocus = useRef(false)
  const { main } = props
  useLayoutEffect(() => {
    if (project !== null || !heldFocus.current) return
    heldFocus.current = false
    const opener = navigation?.opener
    if (opener instanceof HTMLElement && opener !== document.body && opener.isConnected) opener.focus({ preventScroll: true })
    else focusRegion(main.current)
  }, [project, navigation, main])
  if (project === null || !navigation) return null
  return (
    <OpenPanel
      key={newTaskDraftId(project, item)} {...props} project={project} item={item} heldFocus={heldFocus}
      onClose={() => navigation.close()}
      onGeneral={() => navigation.open(project, null)}
      onPickProject={(next) => { if (next !== project) navigation.openPage(next) }}
    />
  )
}

/** Focus a region that no Tab and no click reaches. */
function focusRegion(region: HTMLElement | null) {
  if (!region) return
  region.tabIndex = -1
  region.addEventListener('blur', () => region.removeAttribute('tabindex'), { once: true })
  region.focus({ preventScroll: true })
}

function OpenPanel({ form: Form, allProjects, project, item, heldFocus, onClose, onGeneral, onPickProject }: NewTaskPanelProps & {
  project: string
  item: NewTaskItem | null
  heldFocus: RefObject<boolean>
  onClose: () => void
  onGeneral: () => void
  onPickProject: (projectId: string) => void
}) {
  const beside = useNewTaskPanelBeside()
  const panel = useRef<HTMLElement>(null)
  // A failed list is not read again here: the page would go while it loads (routes.tsx, ProjectScopeRoute).
  const { hasHosts } = useRootHostsDirectory(isHostPrefixed())
  const name = useProjects({ retryOnMount: false }).data?.projects.find(({ id }) => id === project)?.name ?? project
  // On a phone the panel ends above the keyboard, so that Start can scroll into view.
  useKeyboardInsetVar()
  usePanelFocus(panel, heldFocus)
  usePanelEscape(panel, !beside, onClose)
  return (
    <>
      {beside ? null : <DimmedPage panel={panel} onClose={onClose} />}
      {/* As a dialog it keeps Tab inside. Beside the page, Tab goes on to the page. */}
      <FocusScope.FocusScope asChild trapped={!beside} loop={!beside} onMountAutoFocus={keepFocus} onUnmountAutoFocus={keepFocus}>
        <section
          ref={panel}
          tabIndex={-1}
          data-slot="new-task-panel"
          role={beside ? 'region' : 'dialog'}
          aria-modal={beside ? undefined : true}
          aria-label={item ? `New task for ${itemName(item)}` : 'New task'}
          // `!`: the focus rule of styles/accessibility.css is in no layer. The panel has the focus only while it has no field.
          className={beside
            ? 'flex w-[640px] shrink-0 flex-col border-s border-border bg-background outline-none!'
            : 'fixed inset-y-0 end-0 z-50 flex w-full flex-col border-border bg-background pt-[env(safe-area-inset-top)] pr-[env(safe-area-inset-right)] pb-[max(env(safe-area-inset-bottom),var(--kb,0px))] shadow-modal outline-none! md:w-[640px] md:border-s max-md:pl-[env(safe-area-inset-left)]'}
        >
          <header className="flex shrink-0 items-center gap-3 px-4 pt-4 pb-3 md:px-6">
            <div className="min-w-0 flex-1">
              <h2 className="truncate text-lg font-semibold">
                New task{allProjects && !hasHosts && project !== HOSTS_DRAFT ? <>{' '}<span className="font-normal text-muted-foreground">in {name}</span></> : null}
              </h2>
              {item ? (
                <p data-slot="new-task-item" className="flex flex-wrap items-center gap-x-1.5 text-xs text-muted-foreground">
                  <span title={item.title}>For {itemName(item)} ·</span>
                  <button
                    type="button" onClick={onGeneral}
                    className="relative font-medium text-foreground underline decoration-dotted underline-offset-4 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring after:absolute after:inset-x-0 after:inset-y-[min(0px,calc((100%-44px)/2))] after:content-['']"
                  >
                    Go to your general draft
                  </button>
                </p>
              ) : null}
            </div>
            <Button type="button" variant="outline" size="sm" aria-label="Close" onClick={onClose}>
              Close
              <kbd aria-hidden="true" className="font-sans text-xs text-muted-foreground max-md:hidden">Esc</kbd>
            </Button>
          </header>
          <div data-slot="new-task-panel-body" className="min-h-0 flex-1 overflow-x-clip overflow-y-auto overscroll-contain px-4 pt-1 pb-6 md:px-6">
            {project === 'default' ? <ProjectLoading /> : (
              <>
                <BesideProjectScope projectId={project}>
                  <Form projectId={project} item={item} onPickProject={onPickProject} />
                </BesideProjectScope>
                <p className="pt-4 text-xs text-muted-foreground">
                  {item ? 'The number and the link of the item always go with the task. ' : null}Close keeps the text and the attachments. After Start, this page stays and a notice links to the task.
                </p>
              </>
            )}
          </div>
        </section>
      </FocusScope.FocusScope>
    </>
  )
}

/** Nobody named the boot project yet. When both sources fail, the user can ask them again. */
function ProjectLoading() {
  const projects = useProjects({ retryOnMount: false })
  const health = useHealth()
  // Not `isError`: that goes while a query is read again, and the page can do so without end.
  const failed = projects.errorUpdateCount > 0 && health.errorUpdateCount > 0
  return (
    <div className="flex flex-col items-center gap-3 py-6 text-center text-xs text-soft-foreground">
      <p role="status">{failed ? 'The project did not load.' : 'Loading…'}</p>
      {failed ? (
        <Button type="button" variant="outline" size="sm" onClick={() => { void projects.refetch(); void health.refetch() }}>Try again</Button>
      ) : null}
    </div>
  )
}

/** `usePanelFocus` moves the focus, not the scope. */
const keepFocus = (event: Event) => event.preventDefault()

/** The name of the panel first, then the prompt: the form focuses it when it can take text. */
function usePanelFocus(panel: RefObject<HTMLElement | null>, held: RefObject<boolean>) {
  useLayoutEffect(() => {
    const element = panel.current
    element?.focus({ preventScroll: true })
    // The element is still in the page here. After it goes, the focus is on the body.
    return () => { held.current = element?.contains(document.activeElement) === true }
  }, [panel, held])
}

/**
 * Escape closes the panel when nothing in it used the key: a menu, a plan under review, a dialog. On
 * `document`, so it runs after the controls of the form and before the Escape of the page
 * (use-ground-escape.ts), which then leaves the key alone.
 */
function usePanelEscape(panel: RefObject<HTMLElement | null>, modal: boolean, onClose: () => void) {
  const close = useRef(onClose)
  useLayoutEffect(() => { close.current = onClose })
  useEffect(() => {
    // The overlay that uses the key can be gone when the event arrives at `document`.
    let overlay = false
    const before = (event: KeyboardEvent) => {
      if (event.key === 'Escape') overlay = isOverlayOpen(document, panel.current)
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.metaKey || event.ctrlKey || event.altKey || event.shiftKey || event.repeat || event.isComposing) return
      if (event.defaultPrevented || overlay || !(event.target instanceof Node)) return
      if (!panel.current?.contains(event.target) && !(modal && event.target === document.body)) return
      event.preventDefault()
      close.current()
    }
    window.addEventListener('keydown', before, true)
    document.addEventListener('keydown', onKeyDown)
    return () => {
      window.removeEventListener('keydown', before, true)
      document.removeEventListener('keydown', onKeyDown)
    }
  }, [panel, modal])
}

/** A press outside closes an open menu of the form first, and only then the panel. */
function DimmedPage({ panel, onClose }: { panel: RefObject<HTMLElement | null>; onClose: () => void }) {
  const overlay = useRef(false)
  const press = useCallback(() => { overlay.current = isOverlayOpen(document, panel.current) }, [panel])
  return (
    <div
      data-slot="new-task-panel-dim" className="fixed inset-0 z-50 bg-(--nav-scrim)"
      onPointerDown={press} onClick={() => { if (!overlay.current) onClose() }}
    />
  )
}
