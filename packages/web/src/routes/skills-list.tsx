import { useState } from 'react'
import type { RunnerSkill } from '@open-mercato/cezar-api-client/contract/runner-skills'
import { FolderIcon, UserRoundIcon, FoldersIcon } from '@/components/design-icons'
import { SkillDetailBody } from '@/components/skill-detail'
import { Button } from '@/components/ui/button'
import { DisclosureButton, DisclosureSummary } from '@/components/ui/disclosure'
import { Link } from '@/lib/project-router'
import { skillKey } from '@/lib/skills'
import { newTaskPrefillHref } from './new-task-params'
import type { Runner } from '@open-mercato/cezar-api-client'

type GroupKind = 'project' | 'user' | 'plugin' | 'system' | 'other'
export interface SkillGroup { key: string; label: string; kind: GroupKind; skills: RunnerSkill[] }

/** A plugin id can carry its marketplace (`name@market`); the group shows the name. */
const pluginName = (plugin: string) => plugin.split('@')[0] || plugin

const GROUP_ORDER: Record<GroupKind, number> = { project: 0, user: 1, plugin: 2, system: 3, other: 4 }
const FIXED_GROUPS: Record<Exclude<GroupKind, 'plugin'>, string> = {
  project: 'This project', user: 'Your skills', system: 'Built in', other: 'Other',
}

function groupOf(skill: RunnerSkill): Pick<SkillGroup, 'key' | 'label' | 'kind'> {
  if (skill.plugin) return { key: `plugin:${skill.plugin}`, label: pluginName(skill.plugin), kind: 'plugin' }
  const kind: GroupKind = skill.scope === 'repo' ? 'project' : skill.scope === 'user' ? 'user' : skill.scope === 'system' ? 'system' : 'other'
  return { key: kind, label: FIXED_GROUPS[kind], kind }
}

/** Group by plugin, else by scope: project, your skills, plugins by name, built in, other.
 *  Skills keep their incoming order inside a group, so a search keeps its ranking. */
export function groupRunnerSkills(skills: readonly RunnerSkill[]): SkillGroup[] {
  const groups = new Map<string, SkillGroup>()
  for (const skill of skills) {
    const group = groupOf(skill)
    const entry = groups.get(group.key) ?? { ...group, skills: [] }
    entry.skills.push(skill)
    groups.set(group.key, entry)
  }
  return [...groups.values()].sort((a, b) => GROUP_ORDER[a.kind] - GROUP_ORDER[b.kind] || a.label.localeCompare(b.label))
}

/** The plugin header already names the plugin, so the row drops its `plugin:` prefix. */
export function shortSkillName(skill: RunnerSkill): string {
  const prefix = skill.plugin ? `${pluginName(skill.plugin)}:` : ''
  return prefix && skill.name.startsWith(prefix) && skill.name.length > prefix.length ? skill.name.slice(prefix.length) : skill.name
}

const GROUP_ICONS = { project: FolderIcon, user: UserRoundIcon, plugin: FoldersIcon, system: FoldersIcon, other: FoldersIcon }

export function SkillGroups({ groups, openId, searching, runner, account }: {
  groups: readonly SkillGroup[]
  openId: string | null
  searching: boolean
  runner: Runner
  account: string | null
}) {
  const [folded, setFolded] = useState<ReadonlySet<string>>(new Set())
  const toggle = (key: string) => setFolded((current) => {
    const next = new Set(current)
    if (!next.delete(key)) next.add(key)
    return next
  })
  return (
    <div data-slot="skills-list" className="overflow-hidden rounded-xl border border-border bg-card">
      {groups.map((group) => {
        // Groups start open, so a `?skill=` link finds its row; a search shows every match.
        const open = searching || !folded.has(group.key)
        return (
          <section key={group.key} data-slot="skill-group" aria-label={group.label} className="border-border not-first:border-t">
            <GroupHeader group={group} open={open} onToggle={() => toggle(group.key)} />
            {open ? group.skills.map((skill) => (
              <SkillRow key={skillKey(skill)} skill={skill} open={skill.id === openId} runner={runner} account={account} />
            )) : null}
          </section>
        )
      })}
    </div>
  )
}

function GroupHeader({ group, open, onToggle }: { group: SkillGroup; open: boolean; onToggle: () => void }) {
  const Icon = GROUP_ICONS[group.kind]
  return (
    <h2 className="m-0">
      <DisclosureButton open={open} onClick={onToggle}
        className="min-h-10 w-full bg-muted/45 px-3.5 text-xs font-semibold text-muted-foreground focus-visible:outline-2 focus-visible:-outline-offset-2 pointer-hover:text-foreground">
        <Icon aria-hidden="true" className="size-3.5" />
        <span className="min-w-0 truncate">{group.label}</span>
        <span className="font-medium text-soft-foreground">{group.skills.length}</span>
      </DisclosureButton>
    </h2>
  )
}

function SkillRow({ skill, open, runner, account }: { skill: RunnerSkill; open: boolean; runner: Runner; account: string | null }) {
  const start = newTaskPrefillHref({ skill: skill.id, skillPath: skill.path, runner, ...(account ? { account } : {}) })
  return (
    <details data-slot="skill-row" data-skill={skill.id} data-skill-path={skill.path} name="skill-details" open={open || undefined}
      className="group/skill border-t border-border/60 open:bg-sidebar-row-selected">
      {/* Every row opens in place to the full description, its path and Start task. The
          leading chevron says so, so a two-line clamp never reads as a dead end. On a phone the
          title and description stack, so the chevron sits on the title's first line, not centred
          on the whole row (hearsay-tools/squawk#5132). The offset centres the icon (`size-3.5`,
          which follows density) in the title's 13.5px × `leading-snug` line box. From `sm` the
          grid centres the title, and the chevron stays centred with it. */}
      <DisclosureSummary className="min-h-tap max-sm:items-start py-2 pr-3.5 pl-9 max-sm:[&>[data-slot=disclosure-chevron]]:mt-[calc((13.5px*1.375_-_var(--spacing)*3.5)/2)] focus-visible:outline-2 focus-visible:-outline-offset-2 pointer-hover:bg-sidebar-row-hover">
        <span className="grid min-w-0 flex-1 grid-cols-1 items-center gap-x-4 gap-y-0.5 sm:grid-cols-[minmax(10rem,15rem)_minmax(0,1fr)]">
          <span className="truncate text-[13.5px] leading-snug font-semibold text-foreground" title={skill.name}>{shortSkillName(skill)}</span>
          {skill.description
            ? <span className="min-w-0 line-clamp-2 text-[13px] leading-snug text-muted-foreground [overflow-wrap:anywhere] group-open/skill:hidden" title={skill.description}>{skill.description}</span>
            : null}
        </span>
      </DisclosureSummary>
      <div className="pr-3.5 pb-4 pl-14.5">
        <SkillDetailBody skill={skill} heading={null} actions={
          <Button asChild size="sm" data-action="start-task">
            <Link to={start}>Start task</Link>
          </Button>
        } />
      </div>
    </details>
  )
}
