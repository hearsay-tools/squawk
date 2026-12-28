import type { CockpitSettingsSection } from '@open-mercato/cezar-api-client/contract/cockpit-items'
import { cockpitIcon } from '@/components/nav-items'
import { BellIcon, BotIcon, FoldersIcon, GaugeIcon, KeyRoundIcon, PaletteIcon } from '@/components/design-icons'
import { FileCogIcon, FileStackIcon, FileTextIcon, FolderGit2Icon, PuzzleIcon } from 'lucide-react'
import { lazy, type ComponentType, type SVGProps } from 'react'

const GlobalAgentsSection = lazy(() => import('./accounts-section').then((m) => ({ default: m.GlobalAgentsSection })))
const AgentConfigSection = lazy(() => import('./agent-config-section').then((m) => ({ default: m.AgentConfigSection })))
const AgentDefaultsSection = lazy(() => import('./agent-defaults-section').then((m) => ({ default: m.AgentDefaultsSection })))
const AppearanceSection = lazy(() => import('./appearance').then((m) => ({ default: m.AppearanceSection })))
const PluginsSection = lazy(() => import('./plugins/plugins-section').then((m) => ({ default: m.PluginsSection })))
const ProjectsSection = lazy(() => import('./projects-section').then((m) => ({ default: m.ProjectsSection })))
const PromptTemplatesSection = lazy(() => import('./prompt-templates-section').then((m) => ({ default: m.PromptTemplatesSection })))
const ResourcesSection = lazy(() => import('./resources-section').then((m) => ({ default: m.ResourcesSection })))
const SessionContextSection = lazy(() => import('./session-context-section').then((m) => ({ default: m.SessionContextSection })))
const WorktreesSection = lazy(() => import('./worktrees-section').then((m) => ({ default: m.WorktreesSection })))
const GithubLoginSection = lazy(() => import('./github-login-section').then((m) => ({ default: m.GithubLoginSection })))

const PreferencesSection = lazy(() => import('./preferences-section').then((m) => ({ default: m.PreferencesSection })))

/**
 * The Settings section registry (R6 Step 1.3, spec §"Settings"): the ONE place a section is
 * declared. The shell renders the section nav and the routes from this list, so adding a
 * section later is one entry here — no layout work, no route wiring.
 *
 * Since the multi-project split (step 3.5, spec §"Settings split") every entry also declares
 * its `scope`, and that single field decides everything downstream — which URL the section
 * lives at (`/p/<id>/settings/<id>` vs `/settings/global/<id>`), which nav lists it, and which
 * store it writes. The rule of thumb: does the setting describe THIS REPO (agents, worktrees,
 * prompt templates) or the person/machine (appearance, preferences, host
 * resources, the project registry)?
 */

export type SettingsSectionId =
  | 'appearance'
  | 'agents'
  | 'github-login'
  | 'agent-defaults'
  | 'agent-config'
  | 'session-context'
  | 'resources'
  | 'worktrees'
  | 'plugins'
  | 'projects'
  | 'preferences'
  | 'prompt-templates'

/** Which settings area a section belongs to — and therefore which store it writes. */
export type SettingsScope = 'project' | 'global'

export interface SettingsSection {
  id: SettingsSectionId
  title: string
  /** The one-liner under the title — the shell's desktop header and the index cards share it. */
  description: string
  icon: ComponentType<SVGProps<SVGSVGElement>>
  component: ComponentType
  /** `project` → `/p/<projectId>/settings/<id>`, `global` → `/settings/global/<id>`. */
  scope: SettingsScope
}

export const SETTINGS_SECTIONS: SettingsSection[] = [
  // ---- project scope (`/p/<projectId>/settings/…`) — settings that describe THIS repo -------
  { id: 'github-login', title: 'GitHub login', description: 'The GitHub logins that the cockpit and the agents of this project use.', icon: KeyRoundIcon, component: GithubLoginSection, scope: 'project' },
  {
    id: 'agent-defaults',
    title: 'Agent defaults',
    description: 'Default runner, models and system prompt.',
    icon: BotIcon,
    component: AgentDefaultsSection,
    scope: 'project',
  },
  {
    id: 'agent-config',
    title: 'Agent config',
    description: 'Edit the coding agents’ own config files, per scope.',
    icon: FileCogIcon,
    component: AgentConfigSection,
    scope: 'project',
  },
  {
    id: 'session-context',
    title: 'Session context',
    description: 'Text Squawk puts at the start of every agent session it launches.',
    icon: FileStackIcon,
    component: SessionContextSection,
    scope: 'project',
  },
  {
    id: 'worktrees',
    title: 'Worktrees',
    description: 'How many finished task worktrees this project keeps on disk.',
    icon: FolderGit2Icon,
    component: WorktreesSection,
    scope: 'project',
  },
  {
    id: 'prompt-templates',
    title: 'Prompt templates',
    description: 'Reusable snippets for follow-up instructions.',
    icon: FileTextIcon,
    component: PromptTemplatesSection,
    scope: 'project',
  },
  // ---- global scope (`/settings/global/…`) — the user and the machine, in mockup order -----
  {
    id: 'appearance',
    title: 'Appearance',
    description: 'Theme, density and reading width.',
    icon: PaletteIcon,
    component: AppearanceSection,
    scope: 'global',
  },
  {
    id: 'preferences',
    title: 'Preferences',
    description: 'Browser notifications and task archiving after pull requests merge.',
    icon: BellIcon,
    component: PreferencesSection,
    scope: 'global',
  },
  {
    id: 'resources',
    title: 'Resources',
    description: 'Parallel tasks, host load limits and per-task memory across all projects.',
    icon: GaugeIcon,
    component: ResourcesSection,
    scope: 'global',
  },
  {
    id: 'agents',
    title: 'Agents',
    description: 'Install, version and sign-in for each agent, and the agent and models a project uses when it has chosen none.',
    icon: KeyRoundIcon,
    component: GlobalAgentsSection,
    scope: 'global',
  },
  {
    id: 'plugins',
    title: 'Plugins',
    description: 'Install, update and remove plugins, and find new ones on npm and GitHub.',
    icon: PuzzleIcon,
    component: PluginsSection,
    scope: 'global',
  },
  {
    id: 'projects',
    title: 'Projects',
    description: 'The workspace registry and where GitHub checkouts land.',
    icon: FoldersIcon,
    component: ProjectsSection,
    scope: 'global',
  },
]

/**
 * What one settings area's nav and route table actually show — only sections belonging to
 * that scope. The two areas use the same shell, so this filter keeps them apart.
 */
export function visibleSettingsSections(scope: SettingsScope): SettingsSection[] {
  return SETTINGS_SECTIONS.filter((section) => section.scope === scope)
}

/** Settings paths stay synchronous with the section metadata and route matcher. */
export function settingsSectionPath(scope: SettingsScope, id: string): string {
  return scope === 'global' ? `/settings/global/${id}` : `/settings/${id}`
}

export const GLOBAL_SETTINGS_HOME = settingsSectionPath('global', 'appearance')
export const PLUGINS_SETTINGS_PATH = settingsSectionPath('global', 'plugins')

export type SectionEntry = SettingsSection | {
  id: string
  title: string
  description: string
  scope: SettingsScope
  icon: SettingsSection['icon']
  plugin: CockpitSettingsSection
}

export function settingsEntries(scope: SettingsScope, plugins: CockpitSettingsSection[] = []): SectionEntry[] {
  return [
    ...visibleSettingsSections(scope),
    ...plugins.filter(section => section.scope === scope)
      .sort((a, b) => a.order - b.order || (a.id < b.id ? -1 : 1))
      .map(plugin => ({ ...plugin, icon: cockpitIcon(plugin.icon), plugin })),
  ]
}
