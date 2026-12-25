import './settings-interiors.css'
import { ChevronRightIcon } from '@/components/design-icons'
import { ChevronsUpDownIcon } from 'lucide-react'

import { Link as RouterLink, NavLink as RouterNavLink } from 'react-router'
import { FormPage, type PageShellHeaderProps } from '@/components/page-shell'
import { SECTION_PICKER_CLASS } from '@/components/section-page'
import { useActiveProjectIdentity } from '@/components/sidebar-project-header'
import { Link as ScopedLink, NavLink as ScopedNavLink, useActiveProjectId } from '@/lib/project-router'
import { ProjectGeneral } from './project-general'
import { ArchiveOnMergeField } from './archive-on-merge-field'
import { SettingsDraftScope } from './settings-save-bar'
import { useSettingsSections } from '@/lib/capabilities'
import { cn } from '@/lib/utils'
import { PluginSettings } from './plugin-settings'
import { GLOBAL_SETTINGS_HOME, settingsSectionPath, settingsEntries, type SettingsScope, type SectionEntry } from './registry'

/**
 * The registry-driven Settings shell (R6 Step 1.3, spec §"Settings").
 *
 * Layout, both driven by the same `visibleSettingsSections(scope)` so they can never disagree:
 *  - a wide page: the section list is its first column (`SettingsLayout`);
 *  - a narrow page: a section disclosure above the content (on a phone the area index renders the
 *    stacked section list too — the drill-in page small screens expect).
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
 * The PROJECT area leads both navs (section list and disclosure) with a "General" entry
 * pointing at its index, the project dashboard (`ProjectGeneral`). It is not a registry section,
 * but without it the index is a page you can only reach by arriving: every section links to its
 * siblings and none links back.
 *
 * The GLOBAL area has no index page. Its old one only explained what "global" means, which the
 * section list's two scope groups now say on every settings page, so `/settings/global` redirects to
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
 * The Settings main header (board "Main header"): one line in the shared page-header grammar,
 * "<title> · <project>" — or "· every project" in the global area, the same scope words the
 * section list's group labels use. PageShell renders the scope suffix, as on every other page
 * (hearsay-tools/squawk#4948). Desktop titles the page with the section; below `md` the title is
 * the area, "Settings", because the section picker right under it names the section. One h1
 * carries both titles so the page keeps a single heading; `display:none` drops the other from
 * the accessible name.
 */
function useSettingsHeaderProps({
  scope,
  title,
  description,
}: {
  scope: SettingsScope
  title: string
  description?: string | undefined
}): PageShellHeaderProps {
  const projectName = useActiveProjectIdentity().name
  return {
    headerSlot: 'settings-main-header',
    title: (
      <>
        <span className="md:hidden">Settings</span>
        <span className="max-md:hidden">{title}</span>
      </>
    ),
    scope: scope === 'global' ? 'every project' : (projectName ?? 'this project'),
    subtitle: description,
    hideSubtitleOnMobile: true,
    headerExtra:
      scope === 'global' ? (
        <span data-slot="settings-scope-chip" className="sr-only">
          Global settings
        </span>
      ) : null,
  }
}

/** A narrow page uses one section switcher, with ordinary scoped links. */
function SectionPills({ scope, activeId }: {
  scope: SettingsScope
  activeId: string | null
}) {
  const { NavLink } = navComponents(scope)
  const sections = settingsEntries(scope, useSettingsSections())
  return (
    <details key={`${scope}-${activeId}`} className={cn(SECTION_PICKER_CLASS, 'settings-section-picker')}>
      {/* A section switcher, not a fold: the label first, then an up-down chevron at the edge. */}
      <summary>
        <span className="min-w-0 flex-1 truncate">{sections.find((section) => section.id === activeId)?.title ?? 'General'}</span>
        <ChevronsUpDownIcon aria-hidden="true" data-slot="settings-section-picker-icon" className="size-4 shrink-0 text-muted-foreground" />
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
  section: SectionEntry
  scope: SettingsScope
}) {
  const projectId = useActiveProjectId()
  const header = useSettingsHeaderProps({
    scope,
    title: section.title,
    description: section.description,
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
      <div className="settings-route-body flex min-w-0 flex-1 flex-col">
        {/* A narrow page: the picker names the section. A phone hides the header's subtitle, so there
            it sits right under the picker. */}
        <div data-slot="settings-mobile-section" className={cn(SECTION_PICKER_CLASS, 'flex flex-col gap-2')}>
          <SectionPills scope={scope} activeId={section.id} />
          {section.description ? (
            // The header subtitle, visually hidden on phones, is the one screen readers read.
            <p data-slot="settings-mobile-section-subtitle" aria-hidden="true" className="px-1 text-[13px] leading-normal text-muted-foreground md:hidden">
              {section.description}
            </p>
          ) : null}
        </div>
        <section className="settings-panel min-w-0" aria-label={section.title}>
          <h2 className="settings-panel-title sr-only">{section.title}</h2>
          {/* Keyed by project and section: leaving either starts a fresh scope, so a save batch
              still running for the page you left stops instead of finishing under this one. */}
          <SettingsDraftScope key={`${projectId ?? ''}:${section.id}`}>
            {'plugin' in section ? <PluginSettings section={section.plugin} /> : <section.component />}
          </SettingsDraftScope>
        </section>
      </div>
    </FormPage>
  )
}

/** The project area's index, General: the project dashboard plus, on small screens, the registry
 *  as a stacked list of cards (the mobile drill-in page). The global area has none — see the header comment. */
export function SettingsIndexRoute() {
  const sections = settingsEntries('project', useSettingsSections())
  const header = useSettingsHeaderProps({
    scope: 'project',
    title: 'General',
  })
  const projectId = useActiveProjectId()
  return (
    <FormPage route="settings" density="full" className="settings-route" header={header}>
      <div className="settings-route-body flex min-w-0 flex-1 flex-col">
        <SectionPills scope="project" activeId={null} />
        {/* No second h1 for small screens: the app shell's mobile top bar already titles the
            page "Settings" from the nav registry. */}
        <div className="flex min-w-0 flex-1 flex-col gap-5">
          <SettingsDraftScope key={projectId ?? ''}>
            {/* The index is a PAGE, not a menu: the folder, the registry facts, the concurrency
                ceiling and Remove. */}
            <ProjectGeneral />
            <section className="rounded-[10px] border border-card-edge bg-card p-4 shadow-card md:p-5"><ArchiveOnMergeField /></section>
            <section
              aria-labelledby="settings-other-heading"
              data-slot="settings-other-card"
              className="rounded-[10px] border border-card-edge bg-card px-4 pbs-4 pbe-2 shadow-card md:hidden"
            >
              <h2 id="settings-other-heading" className="settings-other-title text-base font-semibold">
                Other project settings
              </h2>
              <ul
                data-slot="settings-index"
                className="mbs-2 flex w-full flex-col divide-y divide-border"
              >
                {sections.map((section) => (
                  <li key={section.id}>
                    <ScopedLink
                      to={settingsSectionPath('project', section.id)}
                      data-section={section.id}
                      className="flex min-h-tap items-center justify-between gap-3 py-3 text-[13px] text-muted-foreground transition-colors hover:text-foreground active:text-foreground"
                    >
                      <span className="min-w-0 truncate">{section.title}</span>
                      <ChevronRightIcon aria-hidden="true" className="size-4 shrink-0 text-soft-foreground" />
                    </ScopedLink>
                  </li>
                ))}
              </ul>
            </section>
            {/* The cross-link out of the project area: the split is only discoverable if it says
                where the other half is. */}
            <p className="w-full text-[12px] text-soft-foreground">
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
