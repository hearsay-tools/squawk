import './settings-interiors.css'
import { ChevronDownIcon, ChevronRightIcon } from '@/components/design-icons'

import { Link as RouterLink, NavLink as RouterNavLink } from 'react-router'
import { FormPage, type PageShellHeaderProps } from '@/components/page-shell'
import { useActiveProjectIdentity } from '@/components/sidebar-project-header'
import { Link as ScopedLink, NavLink as ScopedNavLink, useActiveProjectId } from '@/lib/project-router'
import { ProjectGeneral } from './project-general'
import { ArchiveOnMergeField } from './archive-on-merge-field'
import { SettingsDraftScope } from './settings-save-bar'
import { GLOBAL_SETTINGS_HOME, settingsSectionPath, visibleSettingsSections, type SettingsScope, type SettingsSection } from './registry'

/**
 * The registry-driven Settings shell (R6 Step 1.3, spec §"Settings").
 *
 * Layout, both driven by the same `visibleSettingsSections(scope)` so they can never disagree:
 *  - desktop (`md:`): section navigation lives in the app sidebar;
 *  - mobile: a section disclosure above the content (the area index renders the stacked
 *    section list instead — the drill-in page small screens expect).
 *
 * ONE shell serves both areas since the multi-project split (step 3.5): project settings at
 * `/p/<projectId>/settings/…` and global settings at `/settings/global/…`. The `scope` prop is
 * the whole difference, and it decides two things:
 *  - which sections the nav lists (the registry's `scope` field), and
 *  - how links are built. Project links are project-relative and go through the SCOPED
 *    `project-router` wrappers, which prefix the active `/p/<id>`. Global links must NOT be
 *    prefixed — `/settings/global/*` lives outside every project — so they use the plain
 *    react-router components. Routing a global link through the scoped wrapper would mint
 *    `/p/<id>/settings/global/appearance`, which is not a route.
 *
 * Every section is its own URL, so the h1 is the SECTION title — that is what the page is
 * about; "Settings" is the area. Hidden registry entries are not routed, so their URLs are
 * honest 404s until the section ships.
 *
 * The PROJECT area leads both navs (sidebar and mobile disclosure) with a "General" entry
 * pointing at its index, the project dashboard (`ProjectGeneral`). It is not a registry section,
 * but without it the index is a page you can only reach by arriving: every section links to its
 * siblings and none links back.
 *
 * The GLOBAL area has no index page. Its old one only explained what "global" means, which the
 * sidebar's two scope groups now say on every settings page, so `/settings/global` redirects to
 * `GLOBAL_SETTINGS_HOME` and every global entry point (rail, mobile drawer, cross-link) links
 * there directly.
 */

/** Global links bypass the project prefix; project links get it. See the header comment. */
function navComponents(scope: SettingsScope) {
  return scope === 'global'
    ? { Link: RouterLink, NavLink: RouterNavLink }
    : { Link: ScopedLink, NavLink: ScopedNavLink }
}

/**
 * The Settings main header (board "Main header"): one line, "<Section> · <project>" — or
 * "· every project" in the global area, the same scope words the sidebar's group labels use.
 * Desktop only; below `md` the route keeps its own "Project settings"/"Global settings" title.
 * One h1 carries both so the page keeps a single heading; `display:none` drops the other
 * from the accessible name.
 */
function useSettingsHeaderProps({
  scope,
  title,
  mobileTitle,
  description,
}: {
  scope: SettingsScope
  title: string
  mobileTitle: string
  description?: string | undefined
}): PageShellHeaderProps {
  const projectName = useActiveProjectIdentity().name
  const where = scope === 'global' ? 'every project' : (projectName ?? 'this project')
  return {
    headerSlot: 'settings-main-header',
    title: (
      <>
        <span className="md:hidden">{mobileTitle}</span>
        <span className="max-md:hidden">
          {title}{' '}
          <span data-slot="page-header-scope" className="font-normal text-soft-foreground">
            · {where}
          </span>
        </span>
      </>
    ),
    subtitle: description,
    hideSubtitleOnMobile: true,
    headerExtra: (
      <>
        <span data-slot="settings-mobile-scope" className="mt-1 text-[13px] text-muted-foreground md:hidden">
          {scope === 'global' ? 'Applies to every project' : where}
        </span>
        {scope === 'global' ? (
          <span data-slot="settings-scope-chip" className="sr-only">
            Global settings
          </span>
        ) : null}
      </>
    ),
  }
}

/** Mobile sections use the reference's single disclosure, with ordinary scoped links. */
function SectionPills({ scope, activeId }: {
  scope: SettingsScope
  activeId: SettingsSection['id'] | null
}) {
  const { NavLink } = navComponents(scope)
  const sections = visibleSettingsSections(scope)
  return (
    <details key={`${scope}-${activeId}`} className="settings-section-picker md:hidden">
      <summary>
        {sections.find((section) => section.id === activeId)?.title ?? 'General'}
        <ChevronDownIcon aria-hidden="true" className="size-5 text-muted-foreground" />
      </summary>
      <nav aria-label="Settings sections" data-slot="settings-nav-mobile" data-scope={scope}>
        {scope === 'project' ? <NavLink to="/settings" end data-slot="settings-nav-index">General</NavLink> : null}
        {sections.map((section) => (
          <NavLink key={section.id} to={settingsSectionPath(scope, section.id)} data-section={section.id}>
            {section.title}
          </NavLink>
        ))}
      </nav>
    </details>
  )
}

/** One registered section inside the shell — `/p/<id>/settings/<id>` or `/settings/global/<id>`. */
export function SettingsSectionRoute({
  section,
  scope,
}: {
  section: SettingsSection
  scope: SettingsScope
}) {
  const Body = section.component
  const projectId = useActiveProjectId()
  const header = useSettingsHeaderProps({
    scope,
    title: section.title,
    description: section.description,
    mobileTitle: scope === 'global' ? 'Global settings' : 'Project settings',
  })
  // Every section, Agent config's file editor too, uses the Form template, so all settings
  // cards share one width.
  return (
    <FormPage
      route={scope === 'global' ? `settings-global-${section.id}` : `settings-${section.id}`}
      density="full"
      className="settings-route"
      header={header}
    >
      <div className="settings-route-body flex min-w-0 flex-1 flex-col md:flex-row">
        {/* Small screens: the picker names the section and the section's subtitle sits right under
            it, so the phone states what the page holds as plainly as the desktop header does. */}
        <div data-slot="settings-mobile-section" className="flex flex-col gap-2 md:hidden">
          <SectionPills scope={scope} activeId={section.id} />
          {section.description ? (
            <p data-slot="settings-mobile-section-subtitle" className="px-1 text-[13px] leading-normal text-muted-foreground">
              {section.description}
            </p>
          ) : null}
        </div>
        <section className="settings-panel min-w-0 self-start md:flex-1" aria-label={section.title}>
          <h2 className="settings-panel-title sr-only">{section.title}</h2>
          {/* Keyed by project and section: leaving either starts a fresh scope, so a save batch
              still running for the page you left stops instead of finishing under this one. */}
          <SettingsDraftScope key={`${projectId ?? ''}:${section.id}`}>
            <Body />
          </SettingsDraftScope>
        </section>
      </div>
    </FormPage>
  )
}

/** The project area's index, General: the project dashboard plus, on small screens, the registry
 *  as a stacked list of cards (the mobile drill-in page; desktop navigation lives in the app
 *  sidebar). The global area has none — see the header comment. */
export function SettingsIndexRoute() {
  const header = useSettingsHeaderProps({
    scope: 'project',
    title: 'General',
    mobileTitle: 'Project settings',
  })
  const projectId = useActiveProjectId()
  return (
    <FormPage route="settings" density="full" className="settings-route" header={header}>
      <div className="settings-route-body flex min-w-0 flex-1 flex-col md:flex-row">
        <SectionPills scope="project" activeId={null} />
        {/* No second h1 for small screens: the app shell's mobile top bar already titles the
            page "Settings" from the nav registry. */}
        <div className="flex min-w-0 flex-1 flex-col gap-5">
          <SettingsDraftScope key={projectId ?? ''}>
            {/* The index is a PAGE, not a menu: the folder, the registry facts, the concurrency
                ceiling and Remove. */}
            <ProjectGeneral />
            <section className="rounded-lg border border-card-edge bg-card p-5 shadow-card"><ArchiveOnMergeField /></section>
            <h2 className="settings-other-title mt-6 rounded-t-lg border border-b-0 border-card-edge bg-card px-5 pt-5 text-base font-semibold shadow-card md:hidden">Other project settings</h2>
            <ul
              data-slot="settings-index"
              className="mt-7 flex w-full flex-col gap-5 md:hidden"
            >
              {visibleSettingsSections('project').map((section) => (
                <li key={section.id}>
                  <ScopedLink
                    to={settingsSectionPath('project', section.id)}
                    data-section={section.id}
                    className="flex items-center gap-3.5 rounded-lg border border-card-edge bg-card p-4 shadow-card transition-colors hover:bg-card-2"
                  >
                    <span className="flex size-9 shrink-0 items-center justify-center text-accent-text">
                      <section.icon aria-hidden="true" className="size-4" />
                    </span>
                    <span className="min-w-0 flex-1">
                      <span className="block text-sm font-medium text-foreground">{section.title}</span>
                      <span className="block text-xs text-muted-foreground">{section.description}</span>
                    </span>
                    <ChevronRightIcon aria-hidden="true" className="size-4 shrink-0 text-soft-foreground" />
                  </ScopedLink>
                </li>
              ))}
            </ul>
            {/* The cross-link out of the project area: the split is only discoverable if it says
                where the other half is. */}
            <p className="mt-5 w-full text-[12px] text-soft-foreground">
              Appearance, preferences, host resources and the project registry live in{' '}
              <RouterLink
                to={GLOBAL_SETTINGS_HOME}
                data-slot="settings-global-link"
                className="underline underline-offset-2 hover:text-foreground"
              >
                Global settings
              </RouterLink>
              .
            </p>
          </SettingsDraftScope>
        </div>
      </div>
    </FormPage>
  )
}
