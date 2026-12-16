import type { Runner, RunnerModelCatalogResponse } from '@open-mercato/cezar-api-client'
import type { RunnerModelPreset, RunnersResponse } from '@open-mercato/cezar-api-client/contract/runners'
import { runnerEntry } from '@/api/runners'
import { RUNNER_DEFAULT_LABEL } from './default-labels'

/** One model the picker suggests: the shape of `models.suggested` in `GET /api/v1/runners`. */
export type ModelPreset = RunnerModelPreset

/** A runner's fallback model suggestions, when host discovery is unavailable. Auto omits the model
 *  flag; Claude tier aliases are resolved by the CLI. Explicit pins are appended separately. The
 *  runner's own `models.suggested` from the runners list; none until that list names it. */
function suggestedModels(runners: RunnersResponse | undefined, runner: string): readonly ModelPreset[] | undefined {
  return runnerEntry(runners, runner)?.models.suggested
}

/** Keep recognized presets from another backend out of a runner's custom-model escape hatch
 * (#480).
 * Unknown ids remain valid custom models; only a known cross-runner mismatch is discarded.
 *
 * A runner whose `modelIdScope` is `provider-spanning` serves ids of every provider, so its ids
 * belong to no runner alone and never conflict with another runner; a runner the runners list
 * does not name counts as `own`. This is the cockpit's half of the rule the server
 * states structurally: a runner with no default provider cannot be contradicted, which is why
 * the pi definition's `models.known` is empty in `packages/cezar/src/runners/pi/models.ts`. */
export function modelConflictsWithRunner(
  model: string,
  runner: Runner,
  runners: RunnersResponse | undefined,
): boolean {
  if (!model || suggestedModels(runners, runner)?.some((preset) => preset.id === model)) return false
  const others = (runners?.runners ?? []).filter((other) => other.id !== runner)
  if (others.some((other) => other.models.retired.includes(model))) return true
  return others.some(
    (other) =>
      other.modelIdScope !== 'provider-spanning' &&
      other.models.suggested.some((preset) => preset.id !== '' && preset.id === model),
  )
}

export function modelsForRunner(
  runner: Runner,
  runners: RunnersResponse | undefined,
  catalog?: RunnerModelCatalogResponse,
  customIds: readonly (string | null | undefined)[] = [],
): readonly ModelPreset[] {
  const discovered = catalog?.runner === runner ? catalog.models : []
  const presets = suggestedModels(runners, runner) ?? suggestedModels(runners, 'claude') ?? []
  // The empty preset reads the same on every picker, whatever label the runner plugin sends.
  const base = (discovered.length ? presets.slice(0, 1) : presets).map((model) =>
    model.id === '' ? { ...model, label: RUNNER_DEFAULT_LABEL } : model,
  )
  const seen = new Set(base.map((model) => model.id))
  for (const model of discovered) {
    if (!model.id || seen.has(model.id)) continue
    seen.add(model.id)
    base.push({ id: model.id, label: model.label || model.id, desc: model.description })
  }
  // Native settings may contain a provider-specific/custom id that is not in
  // Squawk's static catalog. Keep it representable so the initial selection
  // matches the agent's own configured default on every backend.
  for (const id of customIds) {
    if (!id || seen.has(id) || modelConflictsWithRunner(id, runner, runners)) continue
    seen.add(id)
    base.push({ id, label: id, desc: 'Custom or legacy model' })
  }
  return base
}
