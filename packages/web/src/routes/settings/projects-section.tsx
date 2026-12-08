import { OptionSelect } from '@/components/option-select'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { FoldersIcon, PlusIcon, XIcon } from '@/components/design-icons'

import { useMemo, useRef, useState } from 'react'
import { Link } from 'react-router'
import { AddProjectDialog } from '@/components/add-project-dialog'

import { putWorkspaceConfig } from '@/api/client'
import {
  useProjects,
  useUpdateProject,
  useWorkspaceConfig,
  workspaceQueryKeys,
} from '@/api/queries'
import {
  PROJECT_TAGS_MAX,
  PROJECT_TAG_MAX_LENGTH,
} from '@open-mercato/cezar-api-client/contract/project-limits'
import type {
  ProjectListEntry,
  ProjectsResponse,
  WorkspaceConfigResponse,
} from '@open-mercato/cezar-api-client'
import { CenteredState } from '@/components/centered-state'
import { Button } from '@/components/ui/button'
import { Popover, PopoverAnchor, PopoverContent } from '@/components/ui/popover'
import { toast } from '@/components/ui/toaster'
import { allProjectTags, suggestTags } from '@/lib/project-tags'
import { cn } from '@/lib/utils'
import { useSavedDraft } from '@/lib/saved-draft'
import { Path } from '@/components/data-primitives'
import { SavedCue, useSavedCue } from './save-cue'
import { SettingsListDetail } from './settings-list-detail'
import { usePathBases } from './use-path-bases'
import { useSettingsDraft } from './settings-save-bar'
import { RemoveProjectDialog, useProjectRemoval } from './remove-project'
import { SETTINGS_LABEL_CLASS, SettingsField } from './settings-field'

/**
 * Global settings → Projects (multi-project spec, step 4.4; mockup
 * `settings-global.html`): the two things that describe the WORKSPACE rather than any one repo —
 * where "Clone from GitHub" puts new checkouts, and the registry itself.
 *
 * Two deliberate decisions live here:
 *
 * 1. **The checkout-root error is the server's, verbatim.** Writability is decided by the
 *    `PUT /api/workspace/config` probe (step 2.7: `mkdir -p`, `access W_OK`, then a real
 *    create/delete round-trip, because W_OK alone lies on a read-only mount). The client cannot
 *    reproduce that from a browser and must not pretend to: this pane renders the 400's `{ error }`
 *    string inline under the field ("not writable: …"), never a generic "invalid path". The one
 *    thing checked locally is emptiness, because an empty field isn't a request worth sending.
 *
 * 2. **Remove only ever DEREGISTERS.** No files are deleted, ever — not the repo, not its tasks,
 *    not its worktrees (`DELETE /api/projects/:id` is a registry filter; see the route). The
 *    button, the confirm title, the confirm body and the section hint all say so, because
 *    "Remove" next to a project path is exactly the kind of button a user reads as "delete my
 *    repo". A project with running tasks is refused server-side with a 409, whose message this
 *    pane surfaces as a toast.
 *
 * The `missing` row (a registered folder that has been deleted or moved) is why the remove
 * affordance lives here rather than in the sidebar: the sidebar greys it out, this is where the
 * user can act on it.
 */

/** Which project the confirm dialog is about — `null` while it is closed. */
type Confirming = ProjectListEntry | null

/** Per-project concurrency bounds — mirror the workspace cap (resources-section.tsx). */
const MAX_PARALLEL_MIN = 1
const MAX_PARALLEL_MAX = 16

/** Human wording for a registry status probe. `not-git` is fully usable (single-queue
 *  degraded mode), so it reads as a note rather than a fault; only `missing` is a problem.
 *  Exported because the project's own General page states the same status about itself. */
export const STATUS_LABEL: Record<ProjectListEntry['status'], string> = {
  ok: 'ok',
  'not-git': 'no git repo',
  missing: 'folder not found',
}

/** `2026-07-20T…` → `Jul 20`, in the reader's locale. Registry timestamps are ISO strings; an
 *  unparseable one (hand-edited config) degrades to an em dash rather than `Invalid Date`. */
function shortDate(iso: string): string {
  const at = new Date(iso)
  if (Number.isNaN(at.getTime())) return '—'
  return at.toLocaleDateString(undefined, { month: 'short', day: 'numeric' })
}

export function ProjectsSection() {
  const config = useWorkspaceConfig()
  const projects = useProjects()

  if (config.isPending || projects.isPending) {
    return (
      <p data-slot="projects-loading" className="p-4 text-[13px] text-soft-foreground md:p-6">
        Loading projects…
      </p>
    )
  }
  if (config.isError || projects.isError) {
    return (
      <CenteredState
        icon={<FoldersIcon />}
        tone="danger"
        title="Project settings did not load"
        subtitle={(config.error ?? projects.error)?.message}
        heading="h2"
      />
    )
  }
  return <ProjectsPane config={config.data} registry={projects.data} />
}

function ProjectsPane({
  config,
  registry,
}: {
  config: WorkspaceConfigResponse
  registry: ProjectsResponse
}) {
  return (
    <div
      data-slot="projects-section"
      className="flex w-full flex-col gap-7"
    >
      <WorkspaceRootField
        configKey="browseRoot"
        value={config.browseRoot}
        title="Default browse folder"
        hint="Where “Open local folder…” starts. The picker cannot navigate above this folder."
        placeholder="~/"
        slot="browse"
        footer="Only affects folder browsing; GitHub checkouts use the separate checkout folder."
      />
      <WorkspaceRootField
        configKey="projectsDir"
        value={config.projectsDir}
        title="Default checkout folder"
        hint="Where “Clone from GitHub” puts new projects: <folder>/<project name>."
        placeholder="~/squawk/projects"
        slot="checkout"
        footer="Only affects new checkouts; projects already registered keep their location."
        refreshProjects
      />
      <RegistryList registry={registry} workspaceMax={config.resources.maxParallel} />
    </div>
  )
}

/** A workspace folder — edited locally, saved explicitly, and validated by the SERVER. */
function WorkspaceRootField({
  configKey,
  value: configuredValue,
  title,
  hint,
  placeholder,
  slot,
  footer,
  refreshProjects = false,
}: {
  configKey: 'browseRoot' | 'projectsDir'
  value: string
  title: string
  hint: string
  placeholder: string
  slot: 'browse' | 'checkout'
  footer: string
  refreshProjects?: boolean
}) {
  const queryClient = useQueryClient()
  // The merged config the PUT answers with lands straight in the workspace-config query. The
  // projects response carries projectsDir for the clone dialog, while every fs-browse result is
  // relative to browseRoot. Invalidate the corresponding authoritative cache after either save.
  const save = useMutation({
    mutationFn: (next: string) =>
      putWorkspaceConfig(configKey === 'browseRoot' ? { browseRoot: next } : { projectsDir: next }),
    onSuccess: (result) => {
      queryClient.setQueryData(workspaceQueryKeys.config, result)
      if (configKey === 'browseRoot') {
        void queryClient.invalidateQueries({ queryKey: workspaceQueryKeys.fsBrowseRoot })
      } else if (refreshProjects) {
        void queryClient.invalidateQueries({ queryKey: workspaceQueryKeys.projects })
      }
    },
  })
  const [value, setValue] = useSavedDraft(configuredValue)
  const trimmed = value.trim()
  useSettingsDraft({
    dirty: trimmed !== configuredValue,
    invalid: trimmed === '',
    save: () => save.mutateAsync(trimmed),
    discard: () => {
      setValue(configuredValue)
      save.reset()
    },
  })
  // The 400's message ("not writable: …"), shown until the next attempt. `save.error` is the
  // ApiError `errorFor` built from the server's own `{ error }` — passed through untouched,
  // because paraphrasing "permission denied on /opt/checkouts" as "invalid path" throws away
  // the only sentence that tells the user what to fix.
  const serverError = save.isError ? save.error.message : null

  return (
    <SettingsField
      title={title}
      hint={`${hint} ${
        configKey === 'browseRoot'
          ? 'Choose an existing folder. Save checks that it is writable.'
          : 'The folder is created if needed. Save checks that it is writable.'
      }`}
    >
      <div className="flex items-center gap-2">
        <input
          type="text"
          spellCheck={false}
          aria-label={title}
          aria-invalid={serverError !== null}
          data-slot={`projects-${slot}-root`}
          value={value}
          disabled={save.isPending}
          placeholder={placeholder}
          onChange={(event) => {
            setValue(event.target.value)
            // Editing clears the stale failure: the message names a path that is no longer in
            // the field, so leaving it up would be a lie about the current value.
            if (save.isError) save.reset()
          }}
          className="block w-full max-w-sm rounded-md border border-input bg-card px-3 py-1.5 font-mono text-sm shadow-xs outline-none focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50 aria-invalid:border-danger disabled:opacity-50"
        />
      </div>
      {serverError !== null ? (
        // The mockup's error line: the reason, then what did NOT happen — a failed probe
        // persists nothing, and saying so stops the reader wondering which value is live.
        <p data-slot={`projects-${slot}-root-error`} role="alert" className="text-xs text-danger">
          {serverError} — setting unchanged
        </p>
      ) : (
        <p className="text-xs text-soft-foreground">
          {footer}
        </p>
      )}
    </SettingsField>
  )
}

function RegistryList({
  registry,
  workspaceMax,
}: {
  registry: ProjectsResponse
  workspaceMax: number
}) {
  const [confirming, setConfirming] = useState<Confirming>(null)
  const [adding, setAdding] = useState(false)
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const remove = useProjectRemoval()
  // One computation for the whole table: the vocabulary is a property of the WORKSPACE, and
  // every row's autocomplete offers the same list.
  const vocabulary = useMemo(() => allProjectTags(registry.projects), [registry.projects])

  const confirmRemoval = () => {
    if (!confirming) return
    const project = confirming
    setConfirming(null)
    remove.confirm(project)
  }

  return (
    <SettingsField
      wide
      title="Registered projects"
      hint="Connected repositories. Removing a project only unregisters it — no files on disk are deleted."
      // The section's primary action sits in its title bar, not after the list: below a tall
      // project detail it fell under the fold at 1440x900 (hearsay-tools/squawk#4936).
      action={<Button data-action="project-add" variant="primary" onClick={() => setAdding(true)}><PlusIcon aria-hidden="true" className="size-4" />Add project</Button>}
    >
      <SettingsListDetail
        slot="project-list"
        label="Projects registered in this workspace"
        items={registry.projects}
        itemKey={(project) => project.id}
        selectedKey={selectedId}
        onSelect={setSelectedId}
        empty={
          <p data-slot="projects-empty" className="text-[13px] text-soft-foreground">
            No projects registered yet.
          </p>
        }
        row={(project) => <ProjectRowSummary project={project} />}
        detail={(project) => (
          <ProjectDetail
            project={project}
            isBoot={project.id === registry.bootProject}
            workspaceMax={workspaceMax}
            vocabulary={vocabulary}
            disabled={remove.isPending}
            onRemove={() => setConfirming(project)}
          />
        )}
      />

      <RemoveProjectDialog
        project={confirming}
        onOpenChange={(open) => !open && setConfirming(null)}
        onConfirm={confirmRemoval}
      />
      {adding ? <AddProjectDialog open onOpenChange={setAdding} /> : null}
    </SettingsField>
  )
}

/** The registry status and source as one compact pill — not a bordered box that reads as a field. */
function ProjectStatusPill({ project }: { project: ProjectListEntry }) {
  return (
    <span data-slot="project-status-pill" className="inline-flex shrink-0 items-center gap-1.5 rounded-full border border-border bg-muted px-2.5 py-0.5 text-[12px] leading-5">
      <span data-slot="project-status" className={project.status === 'missing' ? 'text-danger' : 'text-foreground'}>
        {STATUS_LABEL[project.status]}
      </span>
      {project.status !== 'missing' ? (
        <>
          <span aria-hidden="true" className="text-soft-foreground">·</span>
          <span className="text-soft-foreground">{project.source}</span>
        </>
      ) : null}
    </span>
  )
}

/** A project's row in the compact list: name, root, status and tag count on two lines. */
function ProjectRowSummary({ project }: { project: ProjectListEntry }) {
  const bases = usePathBases()
  const tagCount = project.tags?.length ?? 0
  return (
    <>
      <span className="flex min-w-0 items-center gap-2">
        <span className="settings-list-row-title min-w-0 flex-1">{project.name}</span>
        <span data-slot="project-row-status" className={project.status === 'missing' ? 'shrink-0 text-[12px] text-danger' : 'shrink-0 text-[12px] text-soft-foreground'}>
          {STATUS_LABEL[project.status]}
        </span>
      </span>
      <span className="settings-list-row-meta">
        <Path value={project.root} bases={bases} className="text-[12px]" />
        {tagCount > 0 ? ` · ${tagCount} tag${tagCount === 1 ? '' : 's'}` : ''}
      </span>
    </>
  )
}

/** One project's detail: where it lives, its tags and concurrency (both save on change), Open and Remove. */
function ProjectDetail({
  project,
  isBoot,
  workspaceMax,
  vocabulary,
  disabled,
  onRemove,
}: {
  project: ProjectListEntry
  isBoot: boolean
  workspaceMax: number
  vocabulary: readonly string[]
  disabled: boolean
  onRemove: () => void
}) {
  const tagsCue = useSavedCue()
  const parallelCue = useSavedCue()
  const bases = usePathBases()
  return (
    <div data-slot="project-row" data-project={project.id} className="flex min-w-0 flex-col gap-4">
      <div className="flex min-w-0 flex-col gap-1.5">
        <div className="flex flex-wrap items-center gap-2">
          <h3 className="min-w-0 break-words text-sm font-medium text-foreground">{project.name}</h3>
          <ProjectStatusPill project={project} />
        </div>
        <Path value={project.root} bases={bases} wrap className="text-xs text-soft-foreground" />
        <span className="text-[12px] text-soft-foreground">Added {shortDate(project.addedAt)}</span>
      </div>
      <div data-slot="project-tags-field" className="flex flex-col gap-1.5">
        <span className={SETTINGS_LABEL_CLASS}>
          Tags <SavedCue saved={tagsCue.saved} />
        </span>
        <ProjectTagsEditor project={project} vocabulary={vocabulary} onSaved={tagsCue.flash} />
      </div>
      <label data-slot="project-max-parallel-field" className="flex flex-col gap-1.5">
        <span className={SETTINGS_LABEL_CLASS}>
          Max parallel tasks <SavedCue saved={parallelCue.saved} />
        </span>
        <MaxParallelSelect project={project} workspaceMax={workspaceMax} onSaved={parallelCue.flash} />
      </label>
      <div className="flex flex-wrap items-center gap-2 border-t border-border pt-3">
        {project.status !== 'missing' ? <Button asChild variant="outline"><Link to={`/p/${encodeURIComponent(project.id)}`}>Open</Link></Button> : null}
        <Button
          type="button"
          // A bordered button in the danger ink, the same treatment as the General page's Remove:
          // a ghost read as a disabled label (hearsay-tools/squawk#4936).
          variant="outline"
          // Disabled keeps more of the danger ink than the default half opacity, so it stays legible on dark cards.
          className="text-danger disabled:opacity-70"
          data-action="project-remove"
          // Names the gesture precisely for a screen reader, where the row context that makes a
          // bare "Remove" safe-sounding isn't read out with it — but LEADS with the button's own
          // word, so the accessible name contains the visible one (WCAG 2.5.3 Label in Name) and
          // speech input still reaches the control. Same shape as the General page's button.
          aria-label={`Remove ${project.name} from the workspace — unregisters it, no files are deleted`}
          // The boot project is refused server-side too (it re-registers itself at every start);
          // disabling here means the user gets the explanation before the click, not after.
          title={isBoot ? `Squawk is serving this project — it re-registers itself at every start` : undefined}
          disabled={disabled || isBoot}
          onClick={onRemove}
        >
          Remove
        </Button>
        {isBoot ? (
          <span data-slot="project-remove-boot" className="text-xs text-soft-foreground">
            Squawk is serving this project — it re-registers itself at every start.
          </span>
        ) : null}
      </div>
    </div>
  )
}

/**
 * Per-project tags — the labels that group CONNECTED repositories.
 *
 * The point is cross-repo work: tag the API, the web app and the design system `storefront` and
 * the global Tasks page (`/tasks`) can show all three as one list, or split every project's tasks
 * by tag. Nothing else in Squawk reads them, deliberately — a tag is a lens, not a permission, a
 * queue or a routing rule.
 *
 * Bound to the server value with no local mirror of the list: the chips render `project.tags`
 * and every gesture sends the WHOLE new list through `PATCH /api/projects/:id`, whose answer the
 * hook invalidates the registry with. A failed save therefore reverts by simply not changing
 * anything, and two settings tabs cannot drift into two different tag sets. The only local state
 * is the text being typed, which is not a fact about the project until it is committed.
 *
 * Committing on Enter AND on comma, because both are what people type; blur does NOT commit, on
 * purpose — tabbing out of a half-typed word should not persist it.
 *
 * The field AUTOCOMPLETES from the tags already used anywhere in the registry, and that is not a
 * convenience — it is what makes the feature work. Tags only group anything if two projects spell
 * one the same way, and free text does not converge on its own: `storefront`, `store-front` and
 * `Storefront` are three groups that were meant to be one. The server can only deduplicate within
 * a single project's list; offering the existing vocabulary is what keeps the second repo landing
 * on the same word as the first. Focusing the empty field shows the whole vocabulary, because
 * "which tags exist here?" is the first question someone tagging a second repo has.
 */
export function ProjectTagsEditor({
  project,
  vocabulary,
  onSaved,
}: {
  project: ProjectListEntry
  /** Every tag already in use ANYWHERE in the registry — the autocomplete list. Passed in
   *  rather than derived here so all rows share one computation of the workspace's vocabulary. */
  vocabulary: readonly string[]
  /** Called once a tag change is saved, for the caller's `Saved` cue. */
  onSaved?: () => void
}) {
  const update = useUpdateProject()
  const [draft, setDraft] = useState('')
  const [open, setOpen] = useState(false)
  // Which suggestion the arrow keys are on; -1 = none, and Enter then commits the typed text.
  const [highlight, setHighlight] = useState(-1)
  const inputRef = useRef<HTMLInputElement>(null)
  const tags = project.tags ?? []
  const suggestions = suggestTags(vocabulary, tags, draft)
  const listOpen = open && suggestions.length > 0

  const save = (next: string[]) => {
    update.mutate(
      { id: project.id, tags: next },
      {
        onSuccess: () => onSaved?.(),
        onError: (error: Error) => toast(error.message, { tone: 'danger' }),
      },
    )
  }

  const add = (raw: string) => {
    const tag = raw.trim().slice(0, PROJECT_TAG_MAX_LENGTH)
    setHighlight(-1)
    if (!tag) return
    // Refused locally rather than sent and bounced: the server would normalize the duplicate
    // away and answer 200, which would look like it worked and quietly do nothing.
    if (tags.some((existing) => existing.toLowerCase() === tag.toLowerCase())) {
      setDraft('')
      return
    }
    if (tags.length >= PROJECT_TAGS_MAX) {
      toast(`${project.name} already has the maximum of ${PROJECT_TAGS_MAX} tags`, { tone: 'danger' })
      return
    }
    setDraft('')
    save([...tags, tag])
  }

  const remove = (tag: string) => {
    save(tags.filter((existing) => existing !== tag))
  }

  const listId = `project-tag-suggestions-${project.id}`

  return (
    <div data-slot="project-tags" className="flex flex-wrap items-center gap-1">
      {tags.map((tag) => (
        <span
          key={tag}
          data-slot="project-tag"
          // `whitespace-nowrap`: a hyphenated tag (`open-mercato`) was wrapping mid-word into a
          // two-line chip, which read as two tags.
          className="inline-flex max-w-full items-center gap-1 rounded-full bg-accent-strong/15 py-px pr-1 pl-2 text-xs font-medium whitespace-nowrap text-accent-text"
        >
          {tag}
          <button
            type="button"
            data-action="project-tag-remove"
            // Names the project as well as the tag: in a table of rows that all offer a bare
            // "\u00d7", the row context a sighted reader has is not read out with the control.
            aria-label={`Remove tag ${tag} from ${project.name}`}
            disabled={update.isPending}
            onClick={() => remove(tag)}
            className="rounded-full p-0.5 hover:bg-accent-strong/25 disabled:opacity-50"
          >
            <XIcon className="size-3" aria-hidden="true" />
          </button>
        </span>
      ))}
      {/* A Radix popover rather than an absolutely-positioned div: the registry table sits inside
          `overflow-x-auto`, which would clip an in-flow dropdown. The content is portalled, so it
          escapes that box; the input stays the anchor and keeps focus throughout. */}
      <Popover open={listOpen} onOpenChange={setOpen}>
        <PopoverAnchor asChild>
          <input
            ref={inputRef}
            type="text"
            data-slot="project-tag-input"
            aria-label={`Add a tag to ${project.name}`}
            // Combobox semantics, hand-wired because the listbox is a sibling rather than a
            // child: a screen reader needs to know this input owns a list and which row is active.
            role="combobox"
            aria-expanded={listOpen}
            aria-controls={listOpen ? listId : undefined}
            aria-autocomplete="list"
            aria-activedescendant={
              listOpen && highlight >= 0 ? `${listId}-${highlight}` : undefined
            }
            placeholder={tags.length === 0 ? 'Add tag\u2026' : '+'}
            value={draft}
            maxLength={PROJECT_TAG_MAX_LENGTH}
            disabled={update.isPending}
            onFocus={() => setOpen(true)}
            // Safe BECAUSE the suggestion buttons commit on `mousedown` with the default
            // prevented: picking one never moves focus, so a real blur always means "left the
            // field". This is the only thing that closes the list on an outside click now — see
            // the `onInteractOutside` note below.
            onBlur={() => setOpen(false)}
            onChange={(event) => {
              setOpen(true)
              setHighlight(-1)
              // A comma is a separator everywhere else tags are typed; treating it as one here
              // means pasting `api, web` does the obvious thing instead of one absurd tag.
              if (event.target.value.includes(',')) {
                setDraft(event.target.value.replace(/,/g, ''))
                return
              }
              setDraft(event.target.value)
            }}
            onKeyDown={(event) => {
              if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
                if (suggestions.length === 0) return
                event.preventDefault()
                setOpen(true)
                const step = event.key === 'ArrowDown' ? 1 : -1
                // Wraps through -1, which is "the text I typed" — so arrowing past the end of
                // the list returns to the draft rather than trapping you in the suggestions.
                const next = highlight + step
                setHighlight(next >= suggestions.length ? -1 : next < -1 ? suggestions.length - 1 : next)
                return
              }
              if (event.key === 'Escape' && listOpen) {
                // Closes the list only. The draft survives, because dismissing a suggestion
                // list is not the same gesture as abandoning what you typed.
                event.preventDefault()
                setOpen(false)
                setHighlight(-1)
                return
              }
              if (event.key === 'Enter' || event.key === ',') {
                event.preventDefault()
                add(highlight >= 0 ? (suggestions[highlight] ?? draft) : draft)
                return
              }
              if (event.key === 'Tab') {
                setOpen(false)
                return
              }
              // Backspace on an empty field deletes the last chip \u2014 the standard token-field
              // gesture, and the only way to remove a tag from the keyboard without tabbing back
              // through every \u00d7.
              if (event.key === 'Backspace' && draft === '' && tags.length > 0) {
                event.preventDefault()
                const last = tags[tags.length - 1]
                if (last !== undefined) remove(last)
              }
            }}
            className="h-6 w-16 min-w-0 flex-1 rounded-md border border-input bg-card px-1.5 text-[12px] outline-none focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50 disabled:opacity-50"
          />
        </PopoverAnchor>
        <PopoverContent
          align="start"
          sideOffset={4}
          id={listId}
          role="listbox"
          data-slot="project-tag-suggestions"
          className="w-56 p-1"
          // Focus never leaves the input: this list is an accessory to it, not a place to be.
          onOpenAutoFocus={(event) => event.preventDefault()}
          onCloseAutoFocus={(event) => event.preventDefault()}
          // THE fix for "the list blinks and vanishes on click".
          //
          // The list opens on the input's `focus`, and Radix's DismissableLayer adds its
          // document-level `focusin`/`pointerdown` listeners when the layer mounts — which is
          // during that very same focus dispatch, before it has finished bubbling to the
          // document. The layer therefore saw the focus that OPENED it as an interaction
          // outside itself and dismissed on the spot.
          //
          // Radix cannot distinguish those cases for us here, because the thing being focused
          // (the input) is deliberately outside the layer: this is an anchored listbox, not a
          // popover you move into. So the layer stops owning dismissal entirely and this
          // component owns it — `onBlur` for clicking away, Escape and Tab for the keyboard,
          // and picking a suggestion for the happy path.
          onInteractOutside={(event) => event.preventDefault()}
        >
          <p className="px-2 pt-1 pb-1.5 text-xs text-soft-foreground">
            Tags used in this workspace
          </p>
          {suggestions.map((tag, index) => (
            <button
              key={tag}
              type="button"
              id={`${listId}-${index}`}
              role="option"
              aria-selected={index === highlight}
              data-slot="project-tag-suggestion"
              // `onMouseDown` + preventDefault so the press never blurs the input first, and the
              // field keeps focus for the next tag you want to add.
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => {
                add(tag)
                inputRef.current?.focus()
              }}
              onMouseEnter={() => setHighlight(index)}
              className={cn(
                'flex w-full items-center rounded-sm px-2 py-1 text-left text-[12px] font-medium text-accent-text',
                index === highlight && 'bg-muted',
              )}
            >
              {tag}
            </button>
          ))}
        </PopoverContent>
      </Popover>
    </div>
  )
}

/**
 * Per-project "Max parallel tasks" selector (spec 2026-07-22). `Inherit
 * workspace (N)` is the unset default; `1..16` pins a per-project ceiling.
 * Bound directly to the server value (`project.maxParallel`) and saved on
 * change, mirroring the workspace `Max parallel` control (resources-section.tsx)
 * — a failed save reverts because the value never leaves the server's, and the
 * hook invalidates the projects query so a success re-renders the row. The
 * workspace cap still clamps at runtime, which the section hint explains.
 */
export function MaxParallelSelect({
  project,
  workspaceMax,
  onSaved,
}: {
  project: ProjectListEntry
  workspaceMax: number
  /** Called once the new ceiling is saved, for the caller's `Saved` cue. */
  onSaved?: () => void
}) {
  const update = useUpdateProject()
  // `''` is the inherit sentinel; a number is an explicit per-project ceiling.
  const value = project.maxParallel === undefined ? '' : String(project.maxParallel)
  return (
    <OptionSelect
      aria-label={`Max parallel tasks for ${project.name}`}
      data-slot="project-max-parallel"
      value={value}
      disabled={update.isPending}
      onValueChange={(raw) => {
        const next = raw === '' ? null : Number(raw)
        update.mutate(
          { id: project.id, maxParallel: next },
          {
            onSuccess: () => onSaved?.(),
            onError: (error: Error) => toast(error.message, { tone: 'danger' }),
          },
        )
      }}
      className="settings-select w-full max-w-full bg-card"
      options={[
        { value: '', label: `Inherit workspace (${workspaceMax})` },
        ...Array.from(
          { length: MAX_PARALLEL_MAX - MAX_PARALLEL_MIN + 1 },
          (_, i) => i + MAX_PARALLEL_MIN,
        ).map((n) => ({ value: String(n), label: String(n) })),
      ]}
    />
  )
}
