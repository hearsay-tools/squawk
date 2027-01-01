import { RunnerIcon, RunnerModelLabel } from '@/components/runner-icon'
import { latestSessionStep, observedResult, sessionRunner, workerContinuationStep } from '@open-mercato/cezar-api-client/contract/run-predicates'
import { useRunCacheWriter } from '@/api/use-run-cache-writer'
import type { RunAddress } from '@/api/run-address'
import { ChevronDownIcon, CpuIcon, GaugeIcon, TerminalIcon } from '@/components/design-icons'
import { useMutation } from '@tanstack/react-query'
import { useEffect, useRef, useState, type ReactNode } from 'react'

import { useAgentAccounts } from '@/api/agent-accounts'
import { ApiError, continueRun } from '@/api/client'
import { namingStaleTask } from '@/lib/stale-result'
import { runTitle } from '@/lib/task-groups'
import { useConfig, useHealth, useRunnerModels } from '@/api/queries'
import type { RunnerEntry } from '@open-mercato/cezar-api-client/contract/runners'
import { runnerDisplayName, runnerEntry, useRunners } from '@/api/runners'
import { DEFAULT_AGENT_ACCOUNT_ID } from '@open-mercato/cezar-api-client/contract/agent-profiles'
import type { ApiRun, ContinueResponse, AttachmentInput, Runner } from '@open-mercato/cezar-api-client'
import { PickerPill, PickerPillGroup, RunnerPill } from '@/components/picker-pill'
import {
  effortOptionsForModel,
  modelsForRunner,
  catalogQueryStatus,
  resolveEffort,
  resolveModel,
} from '@/routes/new-task-form'
import { useContinuationProvider } from './continuation-provider'
import { isStoppedBeforeStarting, runActionFlags } from './run-actions'
import { RUNNER_DEFAULT_LABEL } from '@/lib/default-labels'
import { useIsDesktop } from '@/lib/use-desktop'
import { useComposerAtRest } from '@/components/composer/composer-rest'

/** What the thread needs to offer Continue from its composer. */
export interface ContinueAction {
  /** Is there a session to reopen at all? (`runActionFlags.continueRun` — the same gate the
   *  header's Continue button uses.) Everything else is inert when this is false. */
  available: boolean
  /** Whether provider discovery currently permits reopening the session. */
  canContinue: boolean
  /** Fixed recovery copy when no provider can continue the run. */
  reason?: string | undefined
  /** True while provider status is still loading. */
  providerPending: boolean
  startsNewConversation: boolean
  skillRunner: Runner
  skillAccount: string | null
  /** The runner, model and effort pills for the reopened session. */
  pills: ReactNode
  /**
   * Reopen the session, starting it on this prompt. An empty draft is the legacy one-click
   * Continue: the engine opens with its own "Continue.". REJECTS with the server's message
   * rather than toasting itself, so the composer can restore the draft it optimistically
   * cleared — nothing the user typed is lost to a 409.
   */
  continueWith: (text: string, images: AttachmentInput[]) => Promise<ContinueResponse>
}

type ContinueConfig = ReturnType<typeof useConfig>['data']
type ContinueCatalog = ReturnType<typeof useRunnerModels>['data']
type ContinueRunners = ReturnType<typeof useRunners>['data']
type ContinueAccounts = ReturnType<typeof useAgentAccounts>

function resolveContinueModel(
  run: ApiRun, runner: Runner, runnerChanged: boolean, modelsLocked: boolean,
  config: ContinueConfig, catalog: ContinueCatalog, registered: ContinueRunners,
  pickedModel: string | null, pickedEffort: string | null,
) {
  const workerStep = workerContinuationStep(run, isStoppedBeforeStarting(run))
  const currentModel = workerStep ? workerStep.model : run.model
  const currentEffort = workerStep ? workerStep.effort : run.effort
  // While the runner is unchanged, the model pill starts on the run's own pin; switching the
  // runner invalidates that pin and falls back to the new backend's configured default / auto.
  const modelDefaults =
    !modelsLocked && !runnerChanged && currentModel
      ? { ...config?.defaultModels, [runner]: currentModel }
      : config?.defaultModels
  const effectivePickedModel = modelsLocked ? null : pickedModel
  const models = modelsForRunner(runner, registered, catalog, [effectivePickedModel, modelDefaults?.[runner]])
  const model = resolveModel(effectivePickedModel, runner, registered, modelDefaults, catalog)
  const effortOptions = effortOptionsForModel(model, catalog)
  const rawEffort = modelsLocked ? '' : (pickedEffort ?? currentEffort ?? '')
  const effort = resolveEffort(rawEffort, effortOptions)
  const mustClearStoredEffort =
    !modelsLocked && pickedEffort === null && rawEffort !== '' && effort === ''

  return { models, model, effortOptions, effort, mustClearStoredEffort }
}

/**
 * Match server session affinity: a run-account override starts a fresh conversation, while a
 * runner switch falls back to the project's account for that agent.
 */
function resolveContinueAccount(run: ApiRun, runner: Runner, runnerChanged: boolean, repoAccount: ContinueAccounts['repoAccount']) {
  const sessionStep = latestSessionStep(run.steps)
  const workerStep = workerContinuationStep(run, isStoppedBeforeStarting(run))
  const runAccount = workerStep?.agentProfile ?? run.agentProfile ?? sessionStep?.profileId ?? DEFAULT_AGENT_ACCOUNT_ID
  return { sessionStep, workerStep, account: runnerChanged ? repoAccount?.[runner] ?? DEFAULT_AGENT_ACCOUNT_ID : runAccount }
}

type ContinueModel = ReturnType<typeof resolveContinueModel>

function continueRequestBody(
  text: string, images: AttachmentInput[], runnerOverride: Runner | undefined,
  modelsLocked: boolean, runnerChanged: boolean,
  pickedModel: string | null, pickedEffort: string | null,
  { model, effort, mustClearStoredEffort }: ContinueModel,
) {
  return {
    // An empty draft posts no `text` at all, so the server's default opening prompt
    // ("Continue.") still applies — one-click Continue, unchanged.
    text: text.trim() ? text : undefined,
    images: images.length ? images : undefined,
    // Send an override only for a pill the user actually touched; otherwise omit it so the
    // server keeps the run's current backend/model. If that backend disconnected, the
    // connected fallback must be explicit even when the pills were untouched.
    runner: runnerOverride,
    // The model and effort the pills DISPLAY (#411): a picked pill always writes its value,
    // and a runner switch — pick or connected fallback — writes what the pills now show even
    // when untouched, because the switch re-resolves both against the new runner
    // (`modelDefaults`/`resolveEffort` above) and the record must match the display.
    // `undefined` = keep the run's value, `''` = auto.
    model:
      !modelsLocked && (pickedModel !== null || runnerChanged)
        ? model
        : undefined,
    effort:
      !modelsLocked && (pickedEffort !== null || runnerChanged)
        ? effort
        : mustClearStoredEffort
          ? ''
          : undefined,
  }
}

function continueStartsNewConversation(
  run: ApiRun, sessionStep: ReturnType<typeof resolveContinueAccount>['sessionStep'],
  workerStep: ReturnType<typeof resolveContinueAccount>['workerStep'],
  runner: Runner,
) {
  return !!sessionStep && (
    runner !== sessionRunner(sessionStep, run) ||
    (workerStep?.agentProfile ?? run.agentProfile ?? sessionStep.profileId ?? DEFAULT_AGENT_ACCOUNT_ID) !==
      (sessionStep.profileId ?? DEFAULT_AGENT_ACCOUNT_ID)
  )
}

function continueLabels({ models, model, effortOptions, effort }: ContinueModel) {
  return {
    modelLabel: models.find((m) => m.id === model)?.label ?? RUNNER_DEFAULT_LABEL,
    effortLabel: effortOptions.find((option) => option.value === effort)?.label ?? RUNNER_DEFAULT_LABEL,
  }
}

/**
 * The follow-up composer's Continue (#401): the same runner + model pills the /new composer
 * offers, so a follow-up can pick which backend and model reopen the session. The pills DEFAULT
 * to the run's current backend/model — untouched, the POST omits both and the server keeps the
 * run's engine (backward compat).
 *
 * A hook rather than a self-contained button, because the composer owns the draft: the prompt
 * the user typed and the engine they picked have to reach `POST /continue` in ONE request, and
 * the pills' state lives here.
 */
export function useContinueAction(run: ApiRun, address: RunAddress, compact = false): ContinueAction {
  const writer = useRunCacheWriter()
  const available = runActionFlags(run).continueRun
  const config = useConfig(address.projectId)
  // null = "not touched": the pills fall back to the run's current backend/model, so an
  // untouched Continue behaves exactly as before this feature existed.
  const [pickedRunner, setPickedRunner] = useState<Runner | null>(null)
  const [pickedModel, setPickedModel] = useState<string | null>(null)
  const [pickedEffort, setPickedEffort] = useState<string | null>(null)
  // The task route reuses this view across parameter changes, and an owned worker can advance to
  // another workflow step under the same run id, so reset every pill when either changes.
  const pickScope = `${address.projectId}:${run.id}:${workerContinuationStep(run, isStoppedBeforeStarting(run))?.id ?? ''}`
  const [pickedScope, setPickedScope] = useState(pickScope)
  if (pickedScope !== pickScope) {
    setPickedScope(pickScope)
    setPickedRunner(null)
    setPickedModel(null)
    setPickedEffort(null)
  }

  const continuation = useContinuationProvider(run, pickedRunner, address.projectId)
  const { runners, canContinue, currentRunner, runner } = continuation
  // The catalog belongs to the runner this continuation would use (#794), so switching the
  // runner pill re-reads that backend's own models. Only a run that can actually be continued
  // fetches at all — every other thread (running, queued, closed with no session) would be
  // fetching it to render nothing.
  const { sessionStep, workerStep, account } = resolveContinueAccount(run, runner, runner !== currentRunner, useAgentAccounts(address.projectId).repoAccount)
  const health = useHealth()
  const localHandoff = health.data?.capabilities?.localHandoff !== false
  // The runner can come from a stored default that resolves only once the runners list answers,
  // so the catalog waits for the list and never sends an unregistered id.
  const registered = useRunners()
  const catalog = useRunnerModels(runner, available && !health.isPending && !registered.isPending, localHandoff ? account : null)
  const modelsLocked = config.data?.modelsLocked === true
  const runnerChanged = runner !== currentRunner
  const modelSelection = resolveContinueModel(
    run, runner, runnerChanged, modelsLocked, config.data, catalog.data, registered.data, pickedModel, pickedEffort,
  )
  const { models, model, effortOptions, effort } = modelSelection
  const { modelLabel, effortLabel } = continueLabels(modelSelection)

  const mutation = useMutation({
    mutationFn: ({ text, images, expectedResult }: { text: string; images: AttachmentInput[]; expectedResult: string }) => {
      if (!canContinue) {
        return Promise.reject(new Error(continuation.reason ?? 'Connect an agent provider to continue.'))
      }
      return namingStaleTask(runTitle(run), continueRun(address, { expectedResult, ...continueRequestBody(
        text, images, continuation.runnerOverride, modelsLocked, runnerChanged,
        pickedModel, pickedEffort, modelSelection,
      ) }))
    },
    // Capture the run's project at the start: navigation must not retarget the refresh.
    onMutate: () => address,
    onSuccess: (_result, _input, address) => writer.invalidateAfter('continue', address),
    onError: (error, _input, address) => {
      if (error instanceof ApiError && error.status === 409 && address) {
        void writer.invalidateAfter('continue', address)
      }
    },
  })

  const logo = runnerEntry(registered.data, runner)?.logo
  const isWorker = run.delegation?.role === 'worker'
  const desktop = useIsDesktop()
  return {
    skillRunner: runner,
    skillAccount: account,
    available,
    canContinue,
    startsNewConversation: continueStartsNewConversation(run, sessionStep, workerStep, runner),
    reason: continuation.reason,
    providerPending: continuation.providerPending,
    pills: (
      <EngineControls
        key={pickScope}
        compact={compact || !desktop || run.status === 'review'}
        runner={runnerDisplayName(registered.data, runner)} logo={logo} model={modelLabel} effort={effortLabel}
      >
<PickerPillGroup>
        {/* Shown when there is a choice to make, or a signed-out runner to point at its Settings card
            (hearsay-tools/squawk#4116). Owned workers keep their accepted runner and account. */}
        {!isWorker && (runners.length > 1 || continuation.signedOut.length > 0) ? (
          <RunnerPill
            icon={<TerminalIcon aria-hidden="true" className="size-[18px] shrink-0 text-accent-text" />}
            fieldLabel
            runners={runners}
            signedOut={continuation.signedOut}
            value={runner}
            onPick={(next) => {
              // Changing the AGENT invalidates the model pick: presets are per-runner.
              if (next !== runner) {
                setPickedRunner(next)
                setPickedModel(null)
              }
            }}
          />
        ) : (
          <PickerPill
            icon={logo ? <RunnerIcon logo={logo} className="me-0" /> : <TerminalIcon aria-hidden="true" className="size-[18px] shrink-0 text-accent-text" />}
            fieldLabel
            readOnly
            disabledHint={isWorker ? 'Owned workers keep their runner; change model or effort instead.' : undefined}
            slot="session-runner-value"
            ariaLabel="Runner"
            label={runner}
            value={runner}
            onPick={() => {}}
            options={[{ value: runner, label: runner }]}
          />
        )}
        <PickerPill
          icon={<CpuIcon aria-hidden="true" className="size-[18px] shrink-0 text-accent-text" />}
          fieldLabel
          slot="follow-up-model-pill"
          ariaLabel="Model"
          label={modelLabel}
          value={model}
          readOnly={modelsLocked}
          disabledHint="Model selection is locked to native coding-agent settings."
          onPick={(next) => {
            setPickedModel(next)
            const nextOptions = effortOptionsForModel(next, catalog.data)
            if (effort !== '' && resolveEffort(effort, nextOptions) === '') setPickedEffort('')
          }}
          options={models.map((m) => ({ value: m.id, label: m.label, desc: m.desc }))}
          status={catalogQueryStatus(runner, registered.data, catalog)}
        />
        <PickerPill
          icon={<GaugeIcon aria-hidden="true" className="size-[18px] shrink-0 text-accent-text" />}
          fieldLabel
          slot="follow-up-effort-pill"
          ariaLabel="Effort"
          label={effortLabel}
          value={effort}
          readOnly={modelsLocked}
          disabledHint="Effort selection is locked to native coding-agent settings."
          onPick={(next) => setPickedEffort(next)}
          options={effortOptions.map((option) => ({
            value: option.value,
            label: option.label,
            desc: option.desc,
          }))}
        />
</PickerPillGroup>
      </EngineControls>
    ),
    continueWith: (text, images) => mutation.mutateAsync({ text, images, expectedResult: observedResult(run) }),
  }
}

/**
 * The runner, model and effort pills. On the review gate the gate itself is the thing to act on,
 * so the pills fold into one quiet summary line (`Claude Code · sonnet · auto ▾`) that sits in the
 * tool row; one click opens the three pickers and moves focus to the first one. A phone folds them
 * the same way in every state, and again when its composer returns to rest, so the composer stays
 * short (hearsay-tools/squawk#4583).
 */
function EngineControls({ compact, runner, logo, model, effort, children }: {
  compact: boolean; runner: string; logo: RunnerEntry['logo']; model: string; effort: string; children: ReactNode
}) {
  const [open, setOpen] = useState(false)
  // A phone composer that returns to rest folds the opened pickers back into the summary, which
  // names the values picked. Desktop never rests, so the review gate keeps them open as today.
  const atRest = useComposerAtRest()
  const [wasAtRest, setWasAtRest] = useState(atRest)
  if (atRest !== wasAtRest) {
    setWasAtRest(atRest)
    if (atRest) setOpen(false)
  }
  const ref = useRef<HTMLDivElement>(null)
  const folded = compact && !open
  // The summary button unmounts on click, so focus follows to the first picker it opened, or to
  // the group when every picker is read-only: the phone composer leaves rest on that focus.
  useEffect(() => {
    if (open) (ref.current?.querySelector<HTMLElement>('button:not([disabled])') ?? ref.current)?.focus()
  }, [open])
  return (
    <div
      ref={ref}
      data-slot="follow-up-engine"
      data-folded={folded || undefined}
      tabIndex={folded ? undefined : -1}
      className={folded ? 'min-w-0' : 'session-engine-controls outline-hidden'}
    >
      {folded ? (
        <button
          type="button"
          data-slot="follow-up-engine-summary"
          aria-label={`Agent settings: ${runner} · ${model} · ${effort}`}
          title="Change the runner, model or effort"
          onClick={() => setOpen(true)}
          className="inline-flex min-h-tap max-w-full min-w-0 items-center gap-1.5 rounded-md px-2 text-xs text-muted-foreground transition-colors outline-hidden hover:bg-muted hover:text-foreground focus-visible:ring-[3px] focus-visible:ring-ring/50"
        >
          {!logo && <TerminalIcon aria-hidden="true" className="size-4 shrink-0 text-accent-text" />}
          <span className="min-w-0 truncate"><RunnerModelLabel runner={runner} logo={logo} model={model} /> · {effort}</span>
          <ChevronDownIcon aria-hidden="true" className="size-3.5 shrink-0" />
        </button>
      ) : children}
    </div>
  )
}
