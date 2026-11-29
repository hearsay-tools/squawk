/**
 * The one name for "no explicit choice, let the runner decide" (hearsay-tools/squawk#4380). Every
 * model and effort picker — Settings, the composer, follow-ups, Automations — shows it for the
 * empty value, whatever label a runner plugin sends for its own default preset.
 *
 * Not "Auto": some runners offer a real model named `auto`. Not a bare "Default": that reads as
 * the project's default model, which Settings sets and the composer preselects.
 */
export const RUNNER_DEFAULT_LABEL = 'Runner default'
