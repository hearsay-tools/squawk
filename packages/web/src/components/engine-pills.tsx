import { useLayoutEffect, useRef, useState } from 'react'
import { CpuIcon, GaugeIcon, TerminalIcon } from '@/components/design-icons'
import { hasAccountChoice, useRunnerAvailability } from '@/api/agent-accounts'
import { useConfig, useProviderStatus, useRunnerModels } from '@/api/queries'
import { useRunners } from '@/api/runners'
import type { CreateRunInput, Runner } from '@open-mercato/cezar-api-client'
import { PickerPill, PickerPillGroup, RunnerPill, type RunnerAccountChoice } from '@/components/picker-pill'
import { RUNNER_DEFAULT_LABEL } from '@/lib/default-labels'
import {
  effortOptionsForModel,
  modelsForRunner,
  catalogQueryStatus,
  resolveEffort,
  resolveModel,
  resolveRunner,
  runnerOverride,
} from '@/routes/new-task-form'
import './engine-row.css'

/**
 * The runner + model pill pair for the surfaces that START a run outside the /new composer
 * (#401): the GitHub tab's "Run agent on this issue/PR".
 *
 * It keeps that surface consistent with the composer: the resolution quartet
 * (`usableRunners` → `resolveRunner` → `modelsForRunner` → `resolveModel`) and the
 * "hide the runner pill on a single-backend host" rule live here once, read from the same
 * provider/config queries new-task.tsx reads. The composer itself keeps its own inline copy —
 * it threads the pills through a persisted draft this pair has no notion of.
 *
 * The caller owns the pick (`null` = never touched, so the configured default shows through);
 * this component only resolves and renders. `useResolvedEngine` hands back what the POST body
 * needs, so the pick and the thing sent to the server can never disagree.
 */

/** What the user actually touched. `null` on any field means "never touched". */
export interface EnginePick {
  runner: Runner | null
  model: string | null
  /** Reasoning-effort pin (#45). `null` = never touched (auto). */
  effort: string | null
  /**
   * Which login of that agent runs it (spec 2026-07-29-agent-profiles). Three states, and the
   * first two are NOT the same thing: `null` follows the project's selection (and keeps following
   * it if the setting changes before the task starts), `DEFAULT_AGENT_ACCOUNT_ID` names the
   * discovered account *explicitly* — which beats the project selection server-side — and any
   * other value is that account's id.
   */
  account: string | null
}

/** The effective backend, plus what the body rules need to decide what to send. */
export interface ResolvedEngine {
  runner: Runner
  /** A sticky/user pick must ride the request even when it currently equals the default. */
  runnerExplicit: boolean
  model: string
  /** Canonical effort or `''` for auto. */
  effort: string
  /** `auto` plus the selected model's supported levels, or the compatibility fallback. */
  effortOptions: ReturnType<typeof effortOptionsForModel>
  /** The backends this host offers — the runner pill renders only when there is a choice. */
  runners: readonly Runner[]
  /** Registered runners whose CLI is missing; the pill lists them as links to their Settings card. */
  uninstalled: readonly Runner[]
  /** Installed runners with no signed-in account; the pill lists them as sign-in links. */
  signedOut: readonly Runner[]
  /** What the active project's server context would pick from its authoritative config. */
  defaultRunner?: Runner | undefined
  /** True only after provider status confirms at least one connected backend. */
  canRun: boolean
  /** Native agent settings are authoritative; model overrides must be omitted. */
  modelsLocked?: boolean
  providerPending: boolean
  providerError: boolean
  /** Every login for every runner. Empty on the zero-config host, which is why it renders as
   *  the same single-row-per-agent list it always did. */
  accounts: readonly RunnerAccountChoice[]
  /** The per-task account override, already filtered to the RESOLVED runner — see the hook. */
  account: string | null
  /** What the project's setting resolves to per runner, i.e. the row selected until overridden. */
  repoAccount?: Partial<Record<Runner, string>> | undefined
}

/** `projectId` names the project whose config and accounts apply, for a surface that starts a
 *  run in a project other than the active one; without it the active project's apply. */
export function useResolvedEngine(pick: EnginePick, projectId?: string): ResolvedEngine {
  const providers = useProviderStatus()
  const config = useConfig(projectId)
  const registered = useRunners()
  // Agent accounts (spec 2026-07-29-agent-profiles), read through the shared hook the /new composer
  // and the thread's Continue read, so no start surface can disagree about which login runs — or
  // drop a runner whose default account is signed out while another account is connected.
  const { runners, uninstalled, signedOut, accounts, repoAccount, accountFor } = useRunnerAvailability(projectId)
  // `/api/health` is deliberately boot-project-only. Runner policy is per project, so every
  // scoped start surface must read the active project's `/api/config` instead (#699).
  const defaultRunner = config.data?.defaultRunner
  const runner = resolveRunner(pick.runner, runners, defaultRunner ?? runners[0] ?? 'claude')
  // Resolved first: each runner has its own host catalog (#794), so the fetch follows the pick.
  const modelsLocked = config.data?.modelsLocked === true
  // An account belonging to ANOTHER runner is dropped rather than sent: switching runner must not
  // silently carry the previous runner's login along. A signed-out account is replaced by a
  // connected one, so the task never starts on it. Same rule as the composer's.
  const account = accountFor(runner, pick.account)
  const catalog = useRunnerModels(runner, true, account ?? repoAccount?.[runner])
  const model = resolveModel(
    modelsLocked ? null : pick.model,
    runner,
    registered.data,
    config.data?.defaultModels,
    catalog.data,
  )
  const effortOptions = effortOptionsForModel(model, catalog.data)
  return {
    runner,
    runnerExplicit: pick.runner !== null,
    model,
    effort: modelsLocked ? '' : resolveEffort(pick.effort, effortOptions),
    effortOptions,
    runners,
    uninstalled,
    signedOut,
    defaultRunner,
    canRun: providers.isSuccess && runners.length > 0,
    modelsLocked,
    providerPending: providers.isPending,
    providerError: providers.isError,
    accounts,
    account,
    repoAccount,
  }
}

/**
 * The runner/model fields of a create-run body. Shared with the task composer and GitHub hand-over.
 *
 *  - `model`: auto (`''`) stays implicit — the composer's rule, verbatim.
 *  - `runner`: omitted only when it IS what the server would choose anyway.
 *
 * That second rule is deliberately NOT the composer's `runnerCount > 1 ? runner : undefined`.
 * Counting backends answers "is there a choice to make", which is the right question for
 * *rendering the pill* and the wrong one for *omitting the field*: the two diverge exactly
 * when the configured `defaultRunner` is disconnected. Then `resolveRunner` falls back to a
 * connected backend and the model pill lists ITS presets — but the count is 1, so no runner is
 * sent, and the server resolves the omitted field back to the disconnected default. Comparing
 * against the active project's authoritative config default preserves omission when it is safe
 * and explicitly sends the provider-status fallback when it is not. A sticky/user pick always
 * rides the request, so a boot-project snapshot can never erase that intent.
 */
export function engineBody(resolved: ResolvedEngine): Pick<CreateRunInput, 'runner' | 'model' | 'effort'> {
  return {
    runner: runnerOverride(resolved.runner, resolved.defaultRunner, resolved.runnerExplicit),
    model: resolved.modelsLocked ? undefined : resolved.model || undefined,
    effort: resolved.modelsLocked ? undefined : resolved.effort || undefined,
  }
}

/**
 * `engineBody` plus the per-task agent account, for the start surfaces whose endpoint actually
 * takes one (`POST /api/v1/runs`).
 *
 * Conditional spread: `agentProfile: undefined` types the key
 * as always-present while `JSON.stringify` drops it, which the contract-parity tests flag. An
 * untouched pick must put no such key on the wire at all — that is what "follow the project's
 * selection" means, and it is a different request from naming the default account explicitly.
 */
export function engineRunBody(
  resolved: ResolvedEngine,
): Pick<CreateRunInput, 'runner' | 'model' | 'effort' | 'agentProfile'> {
  return {
    ...engineBody(resolved),
    ...(resolved.account ? { agentProfile: resolved.account } : {}),
  }
}

/** The model pill's label: the preset's own, or the one canonical name for the empty value. */
function modelLabel(models: readonly { id: string; label: string }[], model: string): string {
  return models.find((m) => m.id === model)?.label ?? (model === '' ? RUNNER_DEFAULT_LABEL : model)
}

/** Shown when there is a choice to make: more than one runner, or — where accounts are offered —
 *  more than one login for one of them — or a missing CLI to point at its Settings card. */
function runnerPillShown(resolved: ResolvedEngine, accountChoices: readonly RunnerAccountChoice[]): boolean {
  const { runners, uninstalled, signedOut } = resolved
  return runners.length > 1 || uninstalled.length > 0 || signedOut.length > 0 || runners.some((id) => hasAccountChoice(accountChoices, id))
}

export function EnginePills({
  pick,
  onChange,
  disabled = false,
  accounts = false,
  layout,
  projectId,
}: {
  pick: EnginePick
  onChange: (pick: EnginePick) => void
  disabled?: boolean
  /**
   * Offer the agent ACCOUNT as rows of the runner pill. Opt-in per surface, because it must only
   * be shown where the endpoint can honour it: rendering a picker whose choice the server drops on
   * the floor is worse than not offering it. Task creation (`POST /api/v1/runs`) accepts it.
   */
  accounts?: boolean
  /**
   * `'row'` lays the pills out like New Task and Continue (#724): Runner · Model · Effort on one
   * row when the box is wide, Runner + Effort over a full-width Model when it is narrow. Opt-in,
   * so a caller that styles the flat pills itself keeps exactly today's markup.
   */
  layout?: 'row'
  /** The project the run starts in, when it is not the active one (see `useResolvedEngine`). */
  projectId?: string | undefined
}) {
  const boxRef = useRef<HTMLDivElement>(null)
  const focusedBeforeFlip = useRef<HTMLElement | null>(null)
  const [compact, setCompact] = useState(() => typeof window !== 'undefined' && window.innerWidth <= 767)
  // Keep keyboard order aligned with the compact visual order, including a wide sidebar on a
  // desktop viewport. engine-row.css uses the same 550px box-width boundary (as new-task.tsx).
  useLayoutEffect(() => {
    const box = boxRef.current
    if (layout !== 'row' || !box) return
    const measure = () => {
      const next = window.innerWidth <= 767 || box.getBoundingClientRect().width < 550
      // The flip reorders keyed siblings, which moves a DOM node, and Chrome blurs a moved focused
      // node. Remember the owner so the layout effect below can hand focus back.
      const active = document.activeElement
      focusedBeforeFlip.current = active instanceof HTMLElement && box.contains(active) ? active : null
      setCompact(next)
    }
    measure()
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(measure)
    observer?.observe(box)
    window.addEventListener('resize', measure)
    return () => {
      observer?.disconnect()
      window.removeEventListener('resize', measure)
    }
  }, [layout])
  useLayoutEffect(() => {
    const focused = focusedBeforeFlip.current
    focusedBeforeFlip.current = null
    if (focused && focused.isConnected && document.activeElement !== focused) focused.focus()
  }, [compact])
  const resolved = useResolvedEngine(pick, projectId)
  const { runner, model, effort, effortOptions, runners, canRun, modelsLocked } = resolved
  const config = useConfig(projectId)
  const registered = useRunners()
  const catalog = useRunnerModels(runner, true, resolved.account ?? resolved.repoAccount?.[runner])
  const models = modelsForRunner(runner, registered.data, catalog.data, [pick.model, config.data?.defaultModels?.[runner]])
  const unavailable = disabled || !canRun
  const accountChoices = accounts ? resolved.accounts : []
  const showRunnerPill = runnerPillShown(resolved, accountChoices)

  const runnerPill = showRunnerPill ? (
    <RunnerPill
      key="runner"
      icon={<TerminalIcon aria-hidden="true" className="size-[18px] shrink-0 text-accent-text" />}
      fieldLabel
      runners={runners}
      uninstalled={resolved.uninstalled}
      signedOut={resolved.signedOut}
      value={runner}
      accounts={accountChoices}
      account={accounts ? resolved.account : null}
      repoAccount={accounts ? resolved.repoAccount : undefined}
      disabled={unavailable}
      // Changing the AGENT drops the model pick: the presets are per-runner, so a kept model
      // would be a preset the new runner does not have (composer rule). Changing only the
      // ACCOUNT keeps it — the catalog is identical across logins of the same runner.
      // Without accounts every row IS an agent, so that surface keeps its unconditional
      // reset rather than quietly gaining the re-pick-keeps-the-model behaviour.
      onPick={(next, picked) =>
        onChange(
          accounts
            ? { runner: next, account: picked, model: next === runner ? pick.model : null, effort: pick.effort }
            : { runner: next, account: null, model: null, effort: pick.effort },
        )
      }
    />
  ) : null
  const modelPill = (
    <PickerPill
      key="model"
      icon={<CpuIcon aria-hidden="true" className="size-[18px] shrink-0 text-accent-text" />}
      fieldLabel
      slot="model-pill"
      ariaLabel="Model"
      // `resolveModel` returns a member of `models` ('' is the runner-default preset); a caller's
      // list without that preset still names the empty value the one canonical way.
      label={modelLabel(models, model)}
      value={model}
      disabled={unavailable}
      readOnly={modelsLocked === true}
      disabledHint={modelsLocked ? 'Model selection is locked to native coding-agent settings.' : undefined}
      onPick={(next) => {
        const nextOptions = effortOptionsForModel(next, catalog.data)
        onChange({
          ...pick,
          model: next,
          effort: pick.effort === null ? null : resolveEffort(pick.effort, nextOptions),
        })
      }}
      options={models.map((m) => ({ value: m.id, label: m.label, desc: m.desc }))}
      status={catalogQueryStatus(runner, registered.data, catalog)}
    />
  )
  const effortPill = (
    <PickerPill
      key="effort"
      icon={<GaugeIcon aria-hidden="true" className="size-[18px] shrink-0 text-accent-text" />}
      fieldLabel
      slot="effort-pill"
      ariaLabel="Effort"
      label={effortOptions.find((option) => option.value === effort)?.label ?? RUNNER_DEFAULT_LABEL}
      value={effort}
      disabled={unavailable}
      readOnly={modelsLocked === true}
      disabledHint={modelsLocked ? 'Effort selection is locked to native coding-agent settings.' : undefined}
      onPick={(next) => onChange({ ...pick, effort: next })}
      options={effortOptions.map((option) => ({ value: option.value, label: option.label, desc: option.desc }))}
    />
  )

  if (layout !== 'row') {
    return <PickerPillGroup>{runnerPill}{modelPill}{effortPill}</PickerPillGroup>
  }
  return (
    <div ref={boxRef} data-slot="engine-row-box">
      <div data-slot="engine-row" className="engine-row" role="group" aria-label="Agent settings">
        <PickerPillGroup fill="model-pill">
          {compact ? [runnerPill, effortPill, modelPill] : [runnerPill, modelPill, effortPill]}
        </PickerPillGroup>
      </div>
    </div>
  )
}
