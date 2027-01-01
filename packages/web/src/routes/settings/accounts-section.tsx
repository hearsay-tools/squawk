import { ProviderSwitch, useProviderEnablement } from './provider-enablement'
import { RunnerIcon } from '@/components/runner-icon'
import { OptionSelect, type SelectOption } from '@/components/option-select'
import { IdCardIcon } from 'lucide-react'
import { CpuIcon } from '@/components/design-icons'
import { useEffect, useState, type ReactNode } from 'react'
import { useLocation } from 'react-router'

import { useQueries } from '@tanstack/react-query'
import { getAgentAccountStatus } from '@/api/client'

import {
  useAgentProfiles,
  useHealth,
  useAgentAccountStatus,
  useRecheckAgentAccount,
  useProviderStatus,
  useRemoveAgentProfile,
  useRunnerModelCatalogs,
  useUpdateAgentProfile,
  useWorkspaceConfig,
  workspaceQueryKeys,
} from '@/api/queries'
import {
  agentAccountRouteId,
  type AgentProfile,
  type AgentProfilesResponse,
} from '@open-mercato/cezar-api-client/contract/agent-profiles'
import type { RunnerEntry, RunnersResponse } from '@open-mercato/cezar-api-client/contract/runners'
import { planRunner, runnerDisplayName, runnerIds, useRunners } from '@/api/runners'
import { agentCardId } from '@/lib/agents-settings-path'
import { DRY_RUN_MODE, isDryRunVersion, providerStatusPresentation } from '@/lib/status-semantics'
import type {
  BackendCheck,
  ProviderId,
  Runner,
  SetWorkspaceConfigInput,
} from '@open-mercato/cezar-api-client'
import { CenteredState } from '@/components/centered-state'
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { StatusDot, type StatusDotTone } from '@/components/status-dot'
import { toast } from '@/components/ui/toaster'
import { agentPickerRows } from '@/components/default-agent-picker'
import { CATALOG_STATUS_VALUE, catalogQueryStatus, modelsForRunner } from '@/routes/new-task-form'
import { AddAccountDialog } from './add-account-dialog'
import { AccountRecovery, AccountSignIn } from './account-recovery'
import { providerStatusFor } from '@/lib/provider-status'
import { BrowserSignInButton } from './browser-sign-in'
import { ManagedCli } from './managed-cli'
import { REMOTE_SETTINGS_ENABLE_COMMAND, RemoteSettingsNotice, useSettingsAdminRefresh } from './remote-settings-notice'

import { SettingsAgentPicker } from './settings-agent-picker'
import { SavedCue, useSavedCue } from './save-cue'
import { shortPath, type PathBases } from '@/lib/short-path'
import { usePathBases } from './use-path-bases'
import { useWorkspaceConfigSave } from './use-workspace-config-save'

/**
 * Global settings → Agents (spec `.ai/specs/2026-07-29-agent-profiles.md`,
 * hearsay-tools/squawk#4094).
 *
 * One card per registered runner, because the questions a reader has are per agent — is it
 * installed, which version, am I signed in, which folder, and which logins do I have. Each card
 * has an id (`agentCardId`), so the runner picker and the Tools menu link straight to it.
 *
 * Global, for the same reason Projects and Resources are: the binaries and the config dirs
 * describe the person and the machine, never a repo.
 *
 * Permissions follow the server: account rows, Add, Rename and Remove need an editable listing
 * (local only, ADR 0055); managed install and browser sign-in need `settingsAdmin`. A hosted
 * cockpit shows the same cards without what those rules withhold.
 *
 * Rename and Remove live in the account card's action row. Remove requires confirmation. The
 * page shows no account identity: who a login is signed in as never crosses the boundary
 * `provider-auth.ts` keeps.
 *
 * ## Three decisions worth reading
 *
 * 1. **The discovered account is listed but not editable.** It is what `agentHomePaths()` finds —
 *    which honours the vendors' own env vars — so it is a fact, not a setting.
 * 2. **A folder that does not exist yet is not an error.** The documented flow is *add the account
 *    → Connect → the CLI creates the folder*. What must NOT happen is falling back to another
 *    account at run time, and that refusal lives server-side.
 * 3. **Remove only ever DEREGISTERS.** No directory is touched, no session deleted. The confirm
 *    says so out loud, because "Remove" next to a path reads as "delete my folder".
 */

/** Same vocabulary the Providers card uses — one wording for "is this logged in?". A runner nobody
 *  signed in to is optional, not a warning, so its dot is neutral (hearsay-tools/squawk#5138). */
const STATUS_PRESENTATION = {
  connected: providerStatusPresentation('connected'),
  disconnected: { ...providerStatusPresentation('disconnected'), tone: 'neutral' },
  'not-installed': providerStatusPresentation('not-installed'),
  unknown: providerStatusPresentation('unknown'),
} as const satisfies Record<string, { label: string; tone: StatusDotTone }>

export function GlobalAgentsSection() {
  const profiles = useAgentProfiles()
  const runners = useRunners()

  if (profiles.isPending || runners.isPending) {
    return (
      <p data-slot="accounts-loading" className="p-4 text-[13px] text-soft-foreground md:p-6">
        Loading agents…
      </p>
    )
  }
  const error = profiles.error ?? runners.error
  if (error) {
    return (
      <CenteredState
        icon={<IdCardIcon />}
        tone="danger"
        title="Agents did not load"
        subtitle={error.message}
        heading="h2"
      />
    )
  }
  return <AgentsPane data={profiles.data!} runners={runners.data!} />
}

/** A config folder for display: the home folder as `~` (`shortPath`), and a long path cut to its
 *  last three segments. The full path stays in the element's `title`. */
function accountFolder(path: string, bases: PathBases): string {
  const short = shortPath(path, bases)
  const parts = short.split('/')
  return parts.length > 4 ? `…/${parts.slice(-3).join('/')}` : short
}

/** Scroll to the card a link named (`#agent-<id>`) once the cards exist. The router does not
 *  scroll to a hash on client navigation, so a link from the runner picker would land at the
 *  top of the page without this. */
function useScrollToCard() {
  const { hash } = useLocation()
  useEffect(() => {
    if (!hash) return
    const card = document.getElementById(decodeURIComponent(hash.slice(1)))
    if (!card) return
    card.scrollIntoView?.({ block: 'start' })
    card.focus({ preventScroll: true })
  }, [hash])
}

function AgentsPane({ data, runners }: { data: AgentProfilesResponse; runners: RunnersResponse }) {
  const health = useHealth()
  const controls = useProviderEnablement()
  const providers = controls.status
  const accounts = data.profiles.map(account => {
    const current = account.isDefault ? providerStatusFor(providers.data, account.provider) : undefined
    return current?.authFailureId ? { ...account, status: current } : account
  })
  const [adding, setAdding] = useState<ProviderId | null>(null)
  const [confirming, setConfirming] = useState<AgentProfile | null>(null)
  const remove = useRemoveAgentProfile()
  useScrollToCard()
  useSettingsAdminRefresh()

  return (
    <div
      data-slot="accounts-section"
      className="mx-auto flex w-full max-w-2xl flex-col gap-5 p-4 pb-[calc(90px+env(safe-area-inset-bottom))] md:p-6 md:pb-6"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <AgentsReadiness runners={runners} accounts={accounts} />
        <Button type="button" size="sm" variant="outline" disabled={!controls.canDisable} onClick={controls.disableAll}>
          Disable all providers
        </Button>
      </div>
      {providers.isError ? <p role="alert">Provider settings could not be loaded. <button type="button" className="underline" onClick={() => void providers.refetch()}>Retry</button></p> : null}
      <RemoteSettingsNotice risk="Agent accounts run each CLI with the configured host folder" />
      {data.editable ? null : (
        <p data-slot="accounts-hosted" className="text-[13px] text-muted-foreground">
          Agent accounts are read-only on this remote cockpit. Run{' '}
          <code>{REMOTE_SETTINGS_ENABLE_COMMAND}</code> on the host to add, edit, or sign in to accounts here.
        </p>
      )}

      {/* Every agent gets a card, including one that cannot carry a second login: the card is
          where its install state lives, and hiding OpenCode would just move the question
          "is OpenCode set up?" somewhere else. */}
      <div data-slot="agent-cards" className="flex flex-col gap-3">
        {runners.runners.map((entry) => (
          <AgentCard
            key={entry.id}
            entry={entry}
            enablement={<ProviderSwitch entry={entry} controls={controls} />}
            // `checks` is read defensively: health is also patched in place from the WS topic and
            // seeded by route gates, so a partially-populated cache entry is a real state — and
            // "Checking…" is the honest thing to show for it.
            check={health.data?.checks?.find((c) => c.name === entry.id)}
            settingsAdmin={health.data?.capabilities?.settingsAdmin === true}
            runners={runners}
            editable={data.editable}
            accounts={accounts.filter((p) => p.provider === entry.id)}
            canCarryAccounts={data.profileCapableProviders.includes(entry.id)}
            onAdd={() => setAdding(entry.id)}
            onRemove={setConfirming}
          />
        ))}
      </div>

      <DefaultsForNewProjects runners={runners} />

      {/* Keyed by provider so reopening under a different agent starts from a clean form rather
          than the previous agent's half-typed folder. */}
      {adding !== null ? (
        <AddAccountDialog
          key={adding}
          open
          onOpenChange={(open) => !open && setAdding(null)}
          providers={data.profileCapableProviders}
          initialProvider={adding}
        />
      ) : null}

      <AlertDialog open={confirming !== null} onOpenChange={(open) => !open && setConfirming(null)}>
        <AlertDialogContent data-slot="accounts-remove-confirm">
          <AlertDialogHeader>
            <AlertDialogTitle>Remove “{confirming?.label}”?</AlertDialogTitle>
            <AlertDialogDescription>
              This only forgets the account. Nothing in {confirming?.configDir ?? 'this account’s folder'} is deleted — not
              your login, not your sessions. Projects using it fall back to the default account,
              and tasks that ran under it can no longer be resumed from here.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              data-action="accounts-remove-confirm"
              disabled={remove.isPending}
              onClick={() => {
                const target = confirming
                if (!target) return
                remove.mutate(target.id, {
                  onSuccess: () => {
                    setConfirming(null)
                    toast(`Removed ${target.label}`)
                  },
                  // The server's own words: a 409 explains something this pane cannot infer.
                  onError: (error) => toast(error.message, { tone: 'danger' }),
                })
              }}
            >
              Remove
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  )
}

type Readiness = 'ready' | 'setup' | 'off'

/** One account's readiness, as its row shows it: signed in with a usable folder is ready; signed in
 *  with a folder advisory (`Not initialized`, `Unrecognized folder`) still needs setup. `undefined`
 *  while its status is not in yet. */
function accountReadiness(account: AgentProfile, runners: RunnersResponse, status: AgentProfile['status']): Readiness | undefined {
  if (!status) return undefined
  if (status.status !== 'connected') return 'off'
  return folderAdvisory(account, runners, status, false) ? 'setup' : 'ready'
}

/** A runner's readiness: its best account decides, and any account still checking holds back `off`. */
function runnerReadiness(states: readonly (Readiness | undefined)[]): Readiness | 'checking' {
  if (states.includes('ready')) return 'ready'
  if (states.includes('setup')) return 'setup'
  return states.includes(undefined) ? 'checking' : 'off'
}

/** The page's readiness at a glance: how many agents are ready, how many are signed in but need
 *  setup, and how many are not set up yet. An account the listing served without a status reads the
 *  same cached per-account query its row asks, so the strip and the rows agree. */
function AgentsReadiness({ runners, accounts }: { runners: RunnersResponse; accounts: readonly AgentProfile[] }) {
  const providers = useProviderStatus()
  const missing = accounts.filter((account) => account.status === undefined)
  const probes = useQueries({
    queries: missing.map((account) => {
      const routeId = agentAccountRouteId(account)
      return {
        queryKey: workspaceQueryKeys.agentAccountStatus(routeId),
        queryFn: ({ signal }: { signal: AbortSignal }) => getAgentAccountStatus(routeId, { signal }),
        staleTime: 60_000,
        retry: false,
      }
    }),
  })
  // Keyed by route id: every discovered account is `default`, so the id alone would mix providers.
  const probed = new Map(missing.map((account, index) => [agentAccountRouteId(account), probes[index]?.data?.status]))
  const counts = { ready: 0, setup: 0, off: 0, checking: 0, disabled: 0 }
  for (const entry of runners.runners) {
    if (providerStatusFor(providers.data, entry.id)?.enabled === false) {
      counts.disabled += 1
      continue
    }
    const states = accounts
      .filter((account) => account.provider === entry.id)
      .map((account) => accountReadiness(account, runners, account.status ?? probed.get(agentAccountRouteId(account))))
    counts[runnerReadiness(states)] += 1
  }
  const items: ReactNode[] = [
    counts.ready > 0 || counts.setup === 0
      ? <><StatusDot tone={counts.ready > 0 ? 'success' : 'neutral'} />{counts.ready} ready</>
      : null,
    counts.setup > 0 ? <>{counts.ready === 0 ? <StatusDot tone="pending" /> : null}{counts.setup} needs setup</> : null,
    `${counts.off} not set up`,
    counts.disabled > 0 ? `${counts.disabled} disabled` : null,
    counts.checking > 0 ? `${counts.checking} checking` : null,
  ]
  return (
    <p data-slot="agents-readiness" role="status" className="settings-agent-summary text-[13px]">
      {items.filter((item) => item !== null).map((item, index) => (
        <span key={index} className="settings-agent-summary-item">
          {index > 0 ? <span aria-hidden="true" className="settings-agent-summary-sep">·</span> : null}
          <span className="inline-flex items-center gap-1.5">{item}</span>
        </span>
      ))}
    </p>
  )
}

/** The host check, inline in the card's summary. It names the CLI, so the top row reads as the
 *  machine's answer (is the binary there, which version) and never as an account's login state. */
function InstallReadout({ entry, check }: { entry: RunnerEntry; check: BackendCheck | undefined }) {
  if (check === undefined) return <span data-slot="agent-installed">Checking CLI…</span>
  if (!check.available) {
    return (
      <span data-slot="agent-installed">
        CLI not installed{entry.installHint ? <> — <code className="break-all">{entry.installHint}</code></> : null}
      </span>
    )
  }
  const simulated = isDryRunVersion(check.version)
  return (
    <span className="whitespace-nowrap">
      <span data-slot="agent-installed">{simulated ? 'CLI simulated' : 'CLI installed'}</span>
      {/* A middle dot, never parentheses: a version can carry its own. */}
      {check.version ? <><span aria-hidden="true" className="settings-agent-summary-sep">·</span><VersionReadout version={check.version} /></> : null}
    </span>
  )
}

/** The CLI version, or a neutral "Dry run" capability-mode tag when the host runs mock agents. */
function VersionReadout({ version }: { version: string }) {
  if (isDryRunVersion(version)) {
    return (
      <span data-slot="agent-version" data-dry-run="" title={version} className="rounded-full border border-border bg-muted px-2 py-0.5 text-xs font-medium text-muted-foreground">
        {DRY_RUN_MODE.label}
      </span>
    )
  }
  return <><span className="sr-only">, version </span><span data-slot="agent-version" className="text-muted-foreground">{version}</span></>
}

/** Inline summary items joined by a quiet middle dot. `null` items are skipped. */
function SummaryLine({ items }: { items: ReactNode[] }) {
  const shown = items.filter((item) => item !== null && item !== undefined && item !== false)
  if (shown.length === 0) return null
  return (
    <p data-slot="agent-summary" className="settings-agent-summary">
      {shown.map((item, index) => (
        <span key={index} className="settings-agent-summary-item">
          {index > 0 ? <span aria-hidden="true" className="settings-agent-summary-sep">·</span> : null}
          {item}
        </span>
      ))}
    </p>
  )
}

/** The card's top row: name and inline summary on the left, compact actions on the right. */
function AgentHead({ titleId, title, summary, actions }: {
  titleId: string
  title: ReactNode
  summary: ReactNode[]
  actions: ReactNode
}) {
  return (
    <div data-slot="agent-head" className="settings-agent-head">
      <div className="settings-agent-heading">
        <h3 id={titleId} className="settings-account-provider-title">{title}</h3>
        <SummaryLine items={summary} />
      </div>
      {actions ? <div data-slot="accounts-actions" className="settings-account-actions">{actions}</div> : null}
    </div>
  )
}

/** One agent, flattened into a single card: a top row with the name, an inline status summary and
 *  the CLI's own actions, then one quiet line per account. The top row describes the CLI (install
 *  and version, account count) and carries only what acts on the CLI: Add account. Each account
 *  line carries its own login state, folder readiness and actions, so "signed in" never reads as
 *  "the folder is ready" and Recheck never reads as a check of the whole CLI. */
function AgentCard({
  enablement,
  entry,
  check,
  settingsAdmin,
  runners,
  editable,
  accounts,
  canCarryAccounts,
  onAdd,
  onRemove,
}: {
  entry: RunnerEntry
  enablement: ReactNode
  /** The `/api/v1/health` probe for this CLI — the ONE place a version can honestly come from. */
  check: BackendCheck | undefined
  settingsAdmin: boolean
  runners: RunnersResponse
  /** The account listing is editable: local cockpit or host-granted remote settings admin (ADR 0055). */
  editable: boolean
  accounts: AgentProfile[]
  canCarryAccounts: boolean
  onAdd: () => void
  onRemove: (account: AgentProfile) => void
}) {
  const provider = entry.id
  const title = entry.displayName
  // The managed installer reports its own installed and latest versions; it renders only under
  // `settingsAdmin`, so without that grant the host check is the readout.
  const managed = entry.managedInstall === true && settingsAdmin
  const discoveredCount = accounts.filter((account) => account.isDefault).length
  const titleId = `${agentCardId(provider)}-title`
  const addButton = editable && canCarryAccounts
    ? <Button type="button" variant="outline" size="sm" data-action="accounts-add" data-provider={provider} onClick={onAdd}>Add account</Button>
    : null
  const facts = [
    managed ? null : <InstallReadout entry={entry} check={check} />,
    editable || accounts.length > 0 ? (
      <span
        className="settings-account-count"
        title={`${discoveredCount} discovered, ${accounts.length - discoveredCount} added`}
      >
        {accounts.length} {accounts.length === 1 ? 'account' : 'accounts'}
      </span>
    ) : null,
  ]

  return (
    <section
      id={agentCardId(provider)}
      tabIndex={-1}
      aria-labelledby={titleId}
      data-slot="accounts-provider"
      data-provider={provider}
      className="settings-agent-card flex flex-col rounded-lg border border-border bg-card"
    >
      <AgentHead titleId={titleId} title={<><RunnerIcon logo={entry.logo} />{title}</>} summary={facts} actions={<>{enablement}{addButton}</>} />
      {managed ? <ManagedCli runner={provider} /> : null}
      {accounts.length > 0 ? (
        <ul className="settings-agent-accounts">
          {accounts.map((account) => (
            <AccountRow
              key={account.id}
              account={account}
              entry={entry}
              runners={runners}
              editable={editable}
              onRemove={() => onRemove(account)}
            />
          ))}
        </ul>
      ) : null}
      {editable && !canCarryAccounts ? (
        <p data-slot="accounts-single-only" className="settings-agent-note">
          One account only: {title} keeps its login outside its config folder, so a second folder
          would change settings without changing who is billed.
        </p>
      ) : !editable && accounts.length === 0 && entry.browserLogin ? (
        // Fallback for older servers that withhold account rows in hosted mode.
        <div data-slot="hosted-sign-in" className="settings-agent-note flex flex-wrap items-center gap-3">
          <span>Discovered account</span>
          <BrowserSignInButton provider={provider} label={title} />
        </div>
      ) : null}
    </section>
  )
}

/**
 * The runner and model a project that has chosen nothing runs. On this page because it is the same
 * subject as the agents above. DEFAULTS, never overrides: a project's own `.ai/squawk/config.json`
 * still wins key by key. Which account a project uses is that project's own setting.
 */
function DefaultsForNewProjects({ runners }: { runners: RunnersResponse }) {
  const [modelRunner, setModelRunner] = useState<Runner | null>(null)
  const config = useWorkspaceConfig()
  const providerStatus = useProviderStatus()
  // Keep each host catalog available while the model-agent chooser switches (#794).
  const catalogs = useRunnerModelCatalogs(runnerIds(runners))
  const save = useWorkspaceConfigSave()
  const cue = useSavedCue()
  const saveNow = (patch: SetWorkspaceConfigInput) => save.mutate(patch, { onSuccess: cue.flash })

  if (config.data === undefined) return null

  // One row per agent: an account is a project's choice, never a machine-wide one.
  const rows = agentPickerRows([], runners)
  // Absent means "no opinion", and the built-in fallback is claude — the same answer a project with
  // no config gets today. Showing it checked is honest: it IS what an unconfigured project runs.
  const runner = config.data.agentDefaults.runner ?? 'claude'
  const modelChoice = planRunner(modelRunner ?? runner, runnerIds(runners)) ?? (modelRunner ?? runner)
  const models = config.data.agentDefaults.models ?? {}

  return (
    <section data-slot="accounts-defaults" className="flex flex-col gap-3 rounded-lg border border-border bg-card/40 p-3.5">
      <div>
        <h3 className="text-[13px] font-semibold text-foreground">Defaults for new projects</h3>
        <p className="text-[13px] text-muted-foreground">
          What a project runs when it has not chosen for itself — set once instead of per
          repository. A project that has chosen keeps its own. <SavedCue saved={cue.saved} />
        </p>
      </div>

      <SettingsAgentPicker
        rows={rows}
        runner={runner}
        accountFor={() => null}
        providerStatus={providerStatus}
        disabled={save.isPending}
        onPick={(picked) => {
          if (picked !== runner) saveNow({ agentDefaults: { runner: picked } })
        }}
      />

      <div className="settings-account-models flex flex-col gap-2">
        <label className="settings-model-agent-choice">
          <span>Default model for</span>
          <OptionSelect
            aria-label="Model agent"
            className="settings-select max-w-full"
            value={modelChoice}
            onValueChange={(next) => setModelRunner(next as Runner)}
            options={runners.runners.map((entry) => ({ value: entry.id, label: entry.displayName }))}
          />
        </label>
        {runners.runners.filter((entry) => entry.id === modelChoice).map((entry) => (
          <label key={entry.id} className="settings-account-model flex flex-wrap items-center gap-3">
            <CpuIcon className="size-4 text-accent-icon shrink-0" />
            <span className="w-28 shrink-0 text-xs text-muted-foreground">{entry.displayName}</span>
            <OptionSelect
              aria-label={`Default model for ${entry.pickerLabel}`}
              data-slot="accounts-default-model"
              data-runner={entry.id}
              value={models[entry.id] ?? ''}
              disabled={save.isPending}
              onValueChange={(next) =>
                saveNow({
                  // `null` clears the key back to "no opinion" — absence cannot say that in a
                  // partial patch, and a stale value would keep seeding every unconfigured project.
                  agentDefaults: {
                    models: { [entry.id]: next || null } as Partial<
                      Record<Runner, string | null>
                    >,
                  },
                })
              }
              className="settings-select w-64 max-w-full bg-card"
              options={[
                ...modelsForRunner(entry.id, runners, catalogs[entry.id]?.data, [models[entry.id]]).map((model) => ({
                  value: model.id,
                  label: model.label,
                })),
                ...catalogStatusOptions(entry.id, runners, catalogs[entry.id]),
              ]}
            />
          </label>
        ))}
      </div>
    </section>
  )
}

/** The model catalog's status line as a disabled option, when there is one to show. */
function catalogStatusOptions(
  runner: Runner,
  runners: RunnersResponse,
  catalog: ReturnType<typeof useRunnerModelCatalogs>[string] | undefined,
): SelectOption[] {
  const status = catalogQueryStatus(runner, runners, catalog)
  return status ? [{ value: CATALOG_STATUS_VALUE, label: status, disabled: true }] : []
}

/** The account folder's readiness: when the folder is missing or unrecognised, its label replaces
 *  the login state on the status line, and one line of guidance sits under the path. `null` when
 *  the folder is ready or not needed. */
function folderAdvisory(account: AgentProfile, runners: RunnersResponse, status: AgentProfile['status'], editable: boolean):
  { slot: 'account-missing' | 'account-unrecognised'; label: string; guidance: string } | null {
  if (!status || status.requiresAccountHome === false) return null
  if (!account.exists) {
    return {
      slot: 'account-missing',
      label: 'Not initialized',
      guidance: editable
        ? status.status === 'connected'
          ? 'Folder not created yet. Start a task or sign in to create it, then use Recheck.'
          : 'Folder not created yet. Connect will make it.'
        : 'Folder not created on the host yet.',
    }
  }
  if (!account.looksValid && account.configDir) {
    return {
      slot: 'account-unrecognised',
      label: 'Unrecognized folder',
      guidance: `This folder does not look like ${runnerDisplayName(runners, account.provider)} config yet.`,
    }
  }
  return null
}

function AccountStatus({ status, advisory }: {
  status: AgentProfile['status']
  advisory: ReturnType<typeof folderAdvisory>
}) {
  const presentation = status ? STATUS_PRESENTATION[status.status] : undefined
  // ONE readiness state per account. A folder that is missing or unrecognised is the state that
  // matters: a green "Connected" beside "Not initialized" contradicted itself, so the folder's label
  // takes the line, and the sign-in state moves to the tooltip. The dot is amber only for a connected
  // account, where the folder is a real problem; for an optional runner nobody signed in to, it is
  // the next setup step and stays neutral.
  // "Checking…" is a real, distinct state from any probe RESULT: the answer is not in yet.
  // Showing `unknown` here would claim a verification that never ran.
  return advisory ? (
    <span className="inline-flex items-center gap-1.5" title={presentation ? `Sign-in: ${presentation.label}` : undefined}>
      <StatusDot tone={status?.status === 'connected' ? 'pending' : 'neutral'} />
      <span data-slot={advisory.slot} className="text-foreground">{advisory.label}</span>
    </span>
  ) : (
    <span className="inline-flex items-center gap-1.5">
      <StatusDot tone={presentation?.tone ?? 'neutral'} pulse={presentation === undefined} />
      <span data-slot="account-status" className="text-foreground">{presentation?.label ?? 'Checking…'}</span>
    </span>
  )
}

/** One account line. Its actions sit at the line's right edge, Recheck always last, so the
 *  discovered account and added accounts put the same button in the same place. */
function AccountRow({ account, entry, runners, editable, onRemove }: {
  entry: RunnerEntry
  account: AgentProfile; runners: RunnersResponse; editable: boolean; onRemove: () => void
}) {
  const routeId = agentAccountRouteId(account)
  const recheck = useRecheckAgentAccount()
  const bases = usePathBases()
  // The listing carries a status whenever the server has one cached — which, after its boot warm,
  // is the normal case. Only ask for a probe when it does not: an account added mid-session, or a
  // cache that has aged out. Either way the row renders immediately.
  const probed = useAgentAccountStatus(routeId, account.status === undefined)
  const status = account.status ?? probed.data?.status
  const incident = status?.authFailureId
  const advisory = folderAdvisory(account, runners, status, editable)

  const recheckButton = (
    <Button
      type="button"
      variant="outline"
      size="sm"
      data-action="account-recheck"
      disabled={recheck.isPending}
      title="Re-probe this account's login now, instead of waiting for the cached answer"
      onClick={() =>
        recheck.mutate(routeId, {
          onError: (error: Error) => toast(error.message, { tone: 'danger' }),
        })
      }
    >
      {recheck.isPending ? 'Checking…' : 'Recheck'}
    </Button>
  )
  const name = (
    <>
      <span className="settings-account-label">{account.label}</span>
      {account.isDefault ? (
        <Badge variant="outline" data-slot="account-discovered" className="shrink-0 text-xs font-medium text-foreground">
          Discovered
        </Badge>
      ) : null}
    </>
  )
  const path = account.configDir ? (
    <span data-slot="account-path" className="settings-account-path" title={account.path}>
      {accountFolder(account.configDir, bases)}
    </span>
  ) : null
  const guidance = advisory ? (
    <p data-slot="account-folder-guidance" className="settings-account-hint">{advisory.guidance}</p>
  ) : null
  const hint = status?.hint ? <p className="settings-account-hint">{status.hint}</p> : null
  const manage = editable && !account.isDefault ? <AccountManagement account={account} onRemove={onRemove} /> : null
  // Every account line reads the same way: which login and its one readiness state, then the
  // folder on its own line and what to do about it. The login state lives here, never in the
  // card's top row, which describes the CLI alone. The status dot already separates the name from
  // the state, so no middle dot sits between them.
  const readout = (
    <div className="settings-account-readout">
      <div className="settings-account-meta-line">
        {name}
        {!incident && <AccountStatus status={status} advisory={advisory} />}
      </div>
      {path}
      {!incident && <>{guidance}{hint}</>}
    </div>
  )

  return (
    <li data-slot="account-row" data-account={account.id} className="settings-account-line">
      {readout}
      <div data-slot="account-actions" className="settings-account-actions settings-account-row-actions">
        {incident ? (
          <AccountRecovery key={incident} account={account} entry={entry} editable={editable} incidentId={incident} />
        ) : status && status.status !== 'connected' ? (
          <AccountSignIn account={account} entry={entry} editable={editable} />
        ) : null}
        {manage}
        {!incident && recheckButton}
      </div>
    </li>
  )
}

/** Account actions do not fetch identity; Remove still opens the existing confirmation. */
function AccountManagement({ account, onRemove }: { account: AgentProfile; onRemove: () => void }) {
  const [renaming, setRenaming] = useState(false)
  const [draft, setDraft] = useState(account.label)
  const rename = useUpdateAgentProfile()
  return <>
      {/* The discovered account carries no Rename/Remove at all — it is what cezar found, so either
          would imply a setting that does not exist. Nothing is rendered for it, not a disabled
          control, because a greyed-out Remove reads as "not allowed yet" rather than "not a thing". */}
      {account.isDefault ? null : (
        <div
          data-slot="account-manage"
          className="settings-account-management"
        >
          {renaming ? (
            <>
              <input
                type="text"
                autoFocus
                aria-label={`Name for ${account.label}`}
                data-slot="account-rename-input"
                value={draft}
                onChange={(event) => setDraft(event.target.value)}
                className="w-48 rounded-md border border-input bg-card px-2 py-1 text-xs outline-none focus-visible:border-ring"
              />
              <Button
                type="button"
                variant="outline"
                size="sm"
                data-action="account-rename-save"
                disabled={rename.isPending || draft.trim() === '' || draft.trim() === account.label}
                onClick={() =>
                  rename.mutate(
                    { id: account.id, label: draft.trim() },
                    {
                      onSuccess: () => setRenaming(false),
                      onError: (error) => toast(error.message, { tone: 'danger' }),
                    },
                  )
                }
              >
                Save
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={() => {
                  setDraft(account.label)
                  setRenaming(false)
                }}
              >
                Cancel
              </Button>
            </>
          ) : (
            <>
              <Button
                type="button"
                variant="outline"
                size="sm"
                data-action="account-rename"
                onClick={() => setRenaming(true)}
              >
                Rename
              </Button>
              <Button
                type="button"
                variant="outline"
                size="sm"
                data-action="account-remove"
                onClick={onRemove}
              >
                Remove account
              </Button>
              {/* The label is cezar's own; the folder is the account. Saying so here is what keeps
                  Rename from reading as "point this at a different directory". */}
              <span className="text-xs text-muted-foreground">
                Renaming changes what Squawk calls this account, not its folder.
              </span>
            </>
          )}
        </div>
      )}
  </>
}
