import { FileCogIcon } from 'lucide-react'
import { useEffect, useMemo, useState } from 'react'

import { ApiError } from '@/api/client'
import { runnerIds, useRunners } from '@/api/runners'
import { queryKeys, useAgentConfig, useAgentConfigFile, useHealth, usePutAgentConfigFile } from '@/api/queries'
import type { AgentConfigFile, AgentConfigListing, HealthResponse, Runner } from '@open-mercato/cezar-api-client'
import { CenteredState } from '@/components/centered-state'
import { CodeEditor } from '@/components/code-editor'
import { DisclosureCount, MobileDisclosure } from '@/components/code-workbench/mobile-disclosure'
import { DiscardChangesDialog } from '@/components/discard-changes-dialog'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { toast } from '@/components/ui/toaster'
import { availableRunners } from '@/routes/new-task-form'
import { cn } from '@/lib/utils'
import { agentDescriptors, type AgentDescriptor } from './agent-descriptors'
import { useQueryClient } from '@tanstack/react-query'
import { REMOTE_SETTINGS_ENABLE_COMMAND, RemoteSettingsNotice, useSettingsAdminRefresh } from './remote-settings-notice'
import { useSettingsDraft } from './settings-save-bar'
import { Path } from '@/components/data-primitives'
import { shortPath } from '@/lib/short-path'
import { usePathBases } from './use-path-bases'

/**
 * Settings → Agent config (spec #404, regrouped per
 * 2026-07-17-agent-config-by-agent): read and edit the coding agents' OWN config
 * files — raw, per scope, highlighted — grouped BY AGENT. An agent selector
 * first; the selected agent's pane holds its Settings, MCP and Memory files
 * together, driven by the per-agent descriptor table. Squawk never re-serializes;
 * it shows each scope's file and the vendor's own documented precedence, and
 * never claims a merge it does not perform. Writing needs settings
 * administration: a local cockpit, or a remote one whose host operator ran
 * `cez remote-settings enable` (hearsay-tools/cezarion#2428). Otherwise the whole
 * section is read-only (the server refuses every write regardless).
 */

/** What this file actually governs for a run — the honest label the spec insists on. */
function effectLabel(file: AgentConfigFile): string {
  if (file.seeded) return 'Copied into each run’s worktree — takes effect on your next run.'
  if (file.tracked === 'tracked') return 'Runs read the committed copy — this edit applies after you commit it.'
  if (file.tracked === 'outside-repo') return 'Applies to every session on this machine.'
  return 'Personal, git-ignored.'
}

export function AgentConfigSection() {
  const listing = useAgentConfig()
  const refreshSettingsAdmin = useSettingsAdminRefresh()
  const health = useHealth()
  const runnersQuery = useRunners()
  const registered = runnersQuery.data
  const descriptors = useMemo(() => agentDescriptors(registered), [registered])
  const installed = useMemo<Runner[]>(
    () => (health.data ? availableRunners(health.data.checks, registered) : runnerIds(registered)),
    [health.data, registered],
  )

  // Errors first: a failed query must show its message, not the loading line.
  if (runnersQuery.isError) {
    return (
      <CenteredState
        icon={<FileCogIcon />}
        tone="danger"
        title="Runners did not load"
        subtitle={runnersQuery.error.message}
        heading="h2"
      />
    )
  }
  if (listing.isError) {
    return (
      <CenteredState
        icon={<FileCogIcon />}
        tone="danger"
        title="Agent config did not load"
        subtitle={listing.error.message}
        heading="h2"
      />
    )
  }
  if (listing.isPending || registered === undefined) {
    return (
      <p data-slot="agent-config-loading" className="p-4 text-[13px] text-soft-foreground md:p-6">
        Loading agent config…
      </p>
    )
  }
  return <AgentConfigView listing={listing.data} descriptors={descriptors} installed={installed} onOpenFile={refreshSettingsAdmin} />
}

function AgentConfigView({
  listing,
  descriptors,
  installed,
  onOpenFile,
}: {
  listing: AgentConfigListing
  descriptors: readonly AgentDescriptor[]
  installed: Runner[]
  /** Re-reads the host's edit grant: the first file opens on load, so a click no longer mounts the
   *  editor that used to re-read it. */
  onOpenFile: () => Promise<void>
}) {
  const [agentId, setAgentId] = useState<Runner>('claude')
  const [selectedId, setSelectedId] = useState<string | null>(null)
  // The open file holds unsaved edits; a pick that would replace them waits in `pendingPick` for
  // the discard confirmation (hearsay-tools/squawk#4381).
  const [dirty, setDirty] = useState(false)
  const [pendingPick, setPendingPick] = useState<(() => void) | null>(null)
  const [navChoice, setNavChoice] = useState<boolean | null>(null)
  // A saved or default agent id that no runner registered falls back to the first pane.
  const agent = descriptors.find((d) => d.id === agentId) ?? descriptors[0]
  if (agent === undefined) return null
  // With nothing picked yet, the agent's first project file opens, so the editor column always
  // shows a file pane and a first look never lands on a file that applies to every session on the
  // machine. An agent with no project file opens its first file. A pick that left the agent's files
  // falls back the same way.
  const agentFiles = agentFileList(agent, listing)
  const selected = agentFiles.find((f) => f.id === selectedId) ?? defaultFile(agentFiles)

  // Below md the file list folds into one bar while a file is open, so the editor starts high on a
  // phone. A pick closes it; another agent starts closed again unless it has no file to open.
  const navOpen = navChoice ?? selected === null

  const guarded = (pick: () => void) => {
    if (dirty) setPendingPick(() => pick)
    else pick()
  }
  const pickAgent = (id: Runner) => {
    if (id === agent.id) return
    guarded(() => {
      setAgentId(id)
      setSelectedId(null)
      setNavChoice(null)
    })
  }
  const pickFile = (id: string) => {
    setNavChoice(false)
    // The open file again keeps its editor and edits; it only re-reads the grant.
    if (id === selected?.id) {
      void onOpenFile()
      return
    }
    guarded(() => {
      setSelectedId(id)
      void onOpenFile()
    })
  }

  return (
    <div data-slot="agent-config" className="flex flex-col gap-4 p-4 md:gap-5 md:p-6">
      <p className="text-[13px] text-muted-foreground max-md:text-xs">Edit project, local, and user-wide config files for each coding agent.</p>
      {!listing.editable && (
        <div
          data-slot="agent-config-readonly"
          className="rounded-md border border-border bg-muted/40 px-3 py-2 text-[13px] text-muted-foreground"
        >
          Read-only: this remote cockpit cannot edit agent config. You can still see every file and which one wins.
          To edit here, the host operator runs <code>{REMOTE_SETTINGS_ENABLE_COMMAND}</code>.
        </div>
      )}
      <RemoteSettingsNotice risk={`Agent config can define hooks and MCP servers that run commands on the machine running Squawk`} />

      <div data-slot="agent-config-agents" role="tablist" className="flex flex-wrap gap-1">
        {descriptors.map((d) => (
          <button
            key={d.id}
            type="button"
            role="tab"
            aria-selected={d.id === agent.id}
            data-slot="agent-config-agent"
            data-agent={d.id}
            data-selected={d.id === agent.id}
            onClick={() => pickAgent(d.id)}
            className={cn(
              // Height comes from settings-interiors.css (44px at the mobile breakpoint, 40px on desktop);
              // the min width is what keeps a two-letter label like "Pi" a 44px-wide target.
              'flex min-w-tap items-center justify-center gap-2 rounded-md px-3 py-1.5 text-[13px] transition-colors',
              d.id === agent.id ? 'bg-background font-semibold shadow-sm' : 'hover:bg-muted/60',
            )}
          >
            {d.label}
            {!installed.includes(d.id) && (
              <Badge variant="outline" className="text-xs text-soft-foreground">
                Not installed
              </Badge>
            )}
          </button>
        ))}
      </div>

      {agent.note && (
        <p data-slot="agent-config-agent-note" className="text-xs text-muted-foreground">
          {agent.note}
        </p>
      )}

      <div className="grid min-w-0 gap-4 md:gap-6 lg:grid-cols-[minmax(17rem,24rem)_minmax(0,1fr)]">
        <div className="min-w-0">
          <MobileDisclosure
            slot="agent-config-nav-toggle"
            open={navOpen}
            onOpenChange={setNavChoice}
            title={<>Config files <DisclosureCount count={agentFiles.length} /></>}
            detail={selected?.label}
            className="rounded-xl border border-border bg-card"
            openClassName="mt-3 md:mt-0"
          >
            <nav data-slot="agent-config-nav" className="flex min-w-0 flex-col gap-5">
              <AgentPane agent={agent} listing={listing} selectedId={selected?.id ?? null} onSelect={pickFile} />
            </nav>
          </MobileDisclosure>
        </div>
        <div data-slot="agent-config-editor-pane" className="min-w-0">
          {selected ? (
            <FileEditor key={selected.id} file={selected} onDirtyChange={setDirty} />
          ) : (
            // Only an agent with no files at all gets here: a short note, not a full-height empty frame.
            <p data-slot="agent-config-editor-empty" className="rounded-md border border-border bg-muted/40 px-4 py-3 text-[13px] text-soft-foreground">
              This agent has no config files to show.
            </p>
          )}
        </div>
      </div>
      <DiscardChangesDialog
        open={pendingPick !== null}
        subject={selected?.label ?? 'this file'}
        onKeep={() => setPendingPick(null)}
        onDiscard={() => {
          const pick = pendingPick
          setPendingPick(null)
          setDirty(false)
          pick?.()
        }}
      />
    </div>
  )
}

/** The agent's files in pane order. */
function agentFileList(agent: AgentDescriptor, listing: AgentConfigListing): AgentConfigFile[] {
  return agent.groups.flatMap((g) => listing.files.filter(g.files))
}

/** The file that opens before any pick: the first project-scope file, else the first file. */
function defaultFile(files: readonly AgentConfigFile[]): AgentConfigFile | null {
  return files.find((f) => f.scope === 'project') ?? files[0] ?? null
}

const SCOPE_LABEL: Record<AgentConfigFile['scope'], string> = {
  project: 'Project scope',
  local: 'Local scope',
  user: 'User scope',
}

function AgentPane({
  agent,
  listing,
  selectedId,
  onSelect,
}: {
  agent: AgentDescriptor
  listing: AgentConfigListing
  selectedId: string | null
  onSelect: (id: string) => void
}) {
  const bases = usePathBases()
  return (
    <>
      {agent.groups.map((g) => {
        const files = listing.files.filter(g.files)
        const userMcp = g.showsUserMcp ? listing.userMcp : undefined
        // An empty group vanishes unless the descriptor gave it `empty` copy — a group that is
        // empty BY DESIGN (Pi's MCP: "No MCP.") says so and what to try, instead of hiding.
        if (files.length === 0 && !userMcp && !g.empty) return null
        return (
          <section key={g.id} data-slot="agent-config-group" data-group={g.id} data-agent={agent.id}>
            <p className="mb-1 text-xs font-medium uppercase tracking-wide text-soft-foreground">
              {g.label}
            </p>
            {g.note && <p className="mb-2 text-xs text-muted-foreground">{g.note}</p>}
            {files.length === 0 && g.empty && (
              <p
                data-slot="agent-config-group-empty"
                className="rounded-md border border-dashed border-border px-3 py-2 text-xs text-muted-foreground"
              >
                {g.empty}
              </p>
            )}
            <ul className="flex flex-col gap-1">
              {files.map((file) => (
                <li key={file.id}>
                  <button
                    type="button"
                    data-slot="agent-config-file"
                    data-selected={file.id === selectedId}
                    onClick={() => onSelect(file.id)}
                    title={file.label}
                    className={cn(
                      'flex w-full flex-col items-start gap-1 rounded-md px-2 py-1.5 text-left text-[13px] transition-colors',
                      file.id === selectedId ? 'bg-accent-strong/15 text-foreground' : 'hover:bg-muted/60',
                    )}
                  >
                    {/* The full filename on its own line — it wraps, never truncates — and the
                        status badges on a compact subline below it. */}
                    <span data-slot="agent-config-file-name" className="min-w-0 max-w-full break-all font-mono text-[12px]">{file.label}</span>
                    {file.seeded || !file.exists ? (
                      <span data-slot="agent-config-file-meta" className="flex flex-wrap items-center gap-1.5">
                        {file.seeded && (
                          <Badge variant="outline" className="text-xs">
                            Default template
                          </Badge>
                        )}
                        {!file.exists && <span className="text-xs text-muted-foreground">Not created</span>}
                      </span>
                    ) : null}
                  </button>
                </li>
              ))}
            </ul>
            {userMcp && <UserMcpBlock userMcp={userMcp} path={shortPath(userMcp.path, bases)} />}
          </section>
        )
      })}
    </>
  )
}

/** Claude's user/local MCP scopes live in ~/.claude.json (Claude's own state
 *  file) — listed read-only; Squawk never edits it. */
function UserMcpBlock({ userMcp, path }: { userMcp: NonNullable<AgentConfigListing['userMcp']>; path: string }) {
  return (
    <div data-slot="agent-config-user-mcp" className="mt-3">
      <h4 className="mb-1 text-[12px] font-semibold">User &amp; local scopes</h4>
      <p className="mb-2 text-xs text-muted-foreground">
        {/* One unbroken code span: a wrap inside the command split it into a code half and a prose half. */}
        Managed by <code data-slot="agent-config-user-mcp-command" className="whitespace-nowrap font-mono">claude mcp add</code> in{' '}
        <code data-slot="agent-config-user-mcp-path" title={userMcp.path} className="break-all font-mono text-foreground">{path}</code> — Squawk
        does not edit Claude’s state file.
      </p>
      {userMcp.readable ? (
        userMcp.servers.length > 0 ? (
          <ul className="flex flex-wrap gap-1">
            {userMcp.servers.map((name) => (
              <li key={name}>
                <Badge variant="outline" className="font-mono text-xs">
                  {name}
                </Badge>
              </li>
            ))}
          </ul>
        ) : (
          <p className="text-xs text-muted-foreground">No user-scoped MCP servers.</p>
        )
      ) : (
        <p className="text-xs text-muted-foreground">Could not read the file.</p>
      )}
    </div>
  )
}

export function FileEditor({
  file,
  onDirtyChange,
}: {
  file: AgentConfigFile
  /** Told whether the file holds edits the user can save, so a pick can ask before it drops them. */
  onDirtyChange?: (dirty: boolean) => void
}) {
  const fileQuery = useAgentConfigFile(file.id)
  const bases = usePathBases()
  const [draft, setDraft] = useState<string | null>(null)
  const [conflict, setConflict] = useState(false)
  const [formatError, setFormatError] = useState<string | null>(null)

  const loadedVersion = fileQuery.data?.version ?? null
  const content = draft ?? fileQuery.data?.content ?? ''
  const dirty = fileQuery.data ? content !== fileQuery.data.content : false
  const canWrite = file.writable
  const isMcp = file.kind === 'mcp' || file.holdsMcp
  // The tab and file pickers ask before a switch would drop this edit (hearsay-tools/squawk#4381).
  const unsaved = canWrite && dirty
  useEffect(() => {
    onDirtyChange?.(unsaved)
  }, [unsaved, onDirtyChange])
  useEffect(() => () => onDirtyChange?.(false), [onDirtyChange])

  const { save } = useFileSave({
    file,
    content,
    loadedVersion,
    setDraft,
    setConflict,
    setFormatError,
  })

  useSettingsDraft({ dirty: canWrite && dirty, save, discard: () => setDraft(null) })

  // Seed the draft from the server contents; re-seed when the file's version changes underneath.
  useEffect(() => {
    if (fileQuery.data) {
      setDraft(fileQuery.data.content)
      setConflict(false)
      setFormatError(null)
    }
  }, [fileQuery.data?.version, fileQuery.data])

  return (
    <div data-slot="settings-config-editor" data-reports-dirty="" className="flex flex-col gap-2 md:gap-3">
      {/* The scope sits beside the heading, so the file's reach shows before its contents. */}
      <div className="flex flex-wrap items-center gap-2">
        <h3 className="text-sm">Configuration file</h3>
        <Badge variant="outline" data-slot="agent-config-scope" data-scope={file.scope} className="text-[12px]">
          {SCOPE_LABEL[file.scope]}
        </Badge>
      </div>
      <Path data-slot="agent-config-path" value={file.path} bases={bases} className="text-xs text-foreground" />
      <div className="settings-readout flex flex-wrap items-center gap-2">
        <span className="font-mono text-[13px]">{file.label}</span>
        <Badge variant="outline" className="text-[12px] uppercase">
          {file.format}
        </Badge>
        <a
          href={file.docsUrl}
          target="_blank"
          rel="noreferrer"
          className="text-[12px] text-soft-foreground underline hover:text-foreground"
        >
          docs
        </a>
      </div>

      <div className="settings-config-content-heading">
        <h3>{isMcp ? 'MCP configuration' : 'File contents'}</h3>
        {isMcp && <p>Review server commands before saving. MCP servers execute locally.</p>}
      </div>

      {fileQuery.isPending ? (
        <p className="text-[13px] text-soft-foreground">Loading file…</p>
      ) : fileQuery.isError ? (
        <p className="text-[13px] text-destructive">{fileQuery.error.message}</p>
      ) : (
        <EditorFrame file={file} content={content} isMcp={isMcp} onChange={setDraft} />
      )}

      <SaveStateMessages formatError={formatError} conflict={conflict} onReload={() => void fileQuery.refetch()} />

      {canWrite && !file.exists && !dirty ? (
        <p data-slot="agent-config-save-cue" className="text-xs text-muted-foreground">
          Enter content above to create this file.
        </p>
      ) : null}
      <div className="settings-config-save-help">
      <p data-slot="agent-config-precedence" className="text-xs text-muted-foreground">
        {file.precedence}
      </p>
      <p data-slot="agent-config-effect" className="text-xs text-foreground">
        {effectLabel(file)}
        {file.hotReload ? ` ${file.hotReload}` : ''}
      </p>

        <ReadOnlyReason reason={file.readOnlyReason} />
      </div>
    </div>
  )
}

/** The editor, with a faint example over it while a file that does not exist yet is still empty. */
function EditorFrame({
  file,
  content,
  isMcp,
  onChange,
}: {
  file: AgentConfigFile
  content: string
  isMcp: boolean
  onChange: (next: string) => void
}) {
  return (
    <div data-slot="agent-config-editor-frame" className="relative">
      <CodeEditor
        value={content}
        language={file.format}
        readOnly={!file.writable}
        onChange={onChange}
        aria-label={`${file.label} contents`}
        className="h-[210px]"
      />
      {/* The editor has no placeholder, so this overlay sits on its surface, inset by its 1px
          border and with its padding and font, and vanishes on the first keystroke. It wraps, so a
          narrow phone never cuts the example mid-character (hearsay-tools/squawk#4886). */}
      {!file.exists && content === '' && (
        <pre
          data-slot="agent-config-placeholder"
          aria-hidden="true"
          className="pointer-events-none absolute inset-px m-0 overflow-hidden whitespace-pre-wrap [overflow-wrap:anywhere] px-3 py-2 font-mono text-xs leading-[1.7] text-soft-foreground"
        >
          {placeholderFor(file, isMcp)}
        </pre>
      )}
    </div>
  )
}

/** An example for a file that does not exist yet, in the file's own format. Its first line says the
 *  file is not created yet, so the faint text never reads as contents already on disk. */
function placeholderFor(file: AgentConfigFile, isMcp: boolean): string {
  switch (file.format) {
    case 'json':
    case 'jsonc':
      return `// File not created yet — example:\n${isMcp ? '{\n  "mcpServers": {}\n}' : '{\n  "permissions": {}\n}'}`
    case 'markdown':
      return '<!-- File not created yet — write instructions here -->'
    case 'toml':
      return '# File not created yet — example:\n# key = "value"'
    case 'yaml':
      return '# File not created yet — example:\n# key: value'
  }
}

function SaveStateMessages({
  formatError,
  conflict,
  onReload,
}: {
  formatError: string | null
  conflict: boolean
  onReload: () => void
}) {
  return (
    <>
      {formatError && (
        <p data-slot="agent-config-format-error" className="text-[12px] text-destructive">
          {formatError}
        </p>
      )}
      {conflict && (
        <div
          data-slot="agent-config-conflict"
          className="flex items-center justify-between gap-2 rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-[12px]"
        >
          <span>The file changed on disk since you opened it.</span>
          <Button size="sm" variant="outline" onClick={onReload}>
            Reload from disk
          </Button>
        </div>
      )}
    </>
  )
}

function ReadOnlyReason({ reason }: { reason: AgentConfigFile['readOnlyReason'] }) {
  return reason && <p>{reason}</p>
}

function useFileSave({
  file,
  content,
  loadedVersion,
  setDraft,
  setConflict,
  setFormatError,
}: {
  file: AgentConfigFile
  content: string
  loadedVersion: string | null
  setDraft: (draft: string | null) => void
  setConflict: (conflict: boolean) => void
  setFormatError: (error: string | null) => void
}) {
  const put = usePutAgentConfigFile(file.id)
  const queryClient = useQueryClient()
  const refreshSettingsAdmin = useSettingsAdminRefresh()

  /** Rejects on failure, so the page's save bar keeps the file counted as unsaved. */
  const save = () => {
    setFormatError(null)
    setConflict(false)
    return put.mutateAsync(
      { content, version: loadedVersion },
      {
        onSuccess: () => {
          setDraft(null)
        },
        onError: (err) => {
          // A 409 is a version conflict, or the host withdrew the grant since the page loaded.
          if (err instanceof ApiError && err.status === 409) {
            void refreshSettingsAdmin().then(() => {
              const health = queryClient.getQueryData<HealthResponse>(queryKeys.health)
              if (health?.capabilities.settingsAdmin === false) toast(err.message, { tone: 'danger' })
              else setConflict(true)
            })
          } else if (err instanceof ApiError && err.status === 400) setFormatError(err.message)
          else toast((err as Error).message, { tone: 'danger' })
        },
      },
    )
  }

  return { save }
}
