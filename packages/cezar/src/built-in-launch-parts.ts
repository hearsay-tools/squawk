/**
 * The launch parts that ship with Squawk (spec 2026-11-26-launch-slot-and-bundled-jobs § 2,
 * spec 2026-12-03-task-supervisor § 2.3).
 * Core session credentials (`order: 1`), delegation instructions (`order: 5`), bundled features
 * (`automations` `10`, `webhooks` `20`, `jobs` `40`), and artifacts (`order: 30`) keep the default
 * system prompt byte for byte.
 */
import { coreSessionCredentialLaunchPart } from './core/session-credential-launch-part.ts';
import { artifactInstructions, provisionArtifactDirectory } from './task-files/lifecycle.ts';
import { productEnvEntries } from './core/product-env.ts';
import { featureCapabilityEnv } from './core/capability-registry.ts';
import { registerLaunchPart, sealLaunchParts, type LaunchPartDefinition } from './core/launch-registry.ts';

export { coreSessionCredentialLaunchPart };

/** The run's artifact directory as env, and the artifact contract. */
export const artifactsLaunchPart: LaunchPartDefinition = {
  id: 'artifacts',
  order: 30,
  contribute({ dataDir, runId, cockpit, projectId }) {
    const directory = provisionArtifactDirectory(dataDir, runId);
    // Headless runs have a registered owner but no cockpit address to supply it.
    const env = productEnvEntries('ARTIFACTS_DIR', directory);
    if (!cockpit && projectId) Object.assign(env, productEnvEntries('PROJECT_ID', projectId));
    return { env, prompt: artifactInstructions(directory) };
  },
};

/**
 * Every reserved feature's effective bit (`HSQ_PREVIEW`), from the registered
 * capability, so a profile env cannot contradict the served bit and an absent feature reads `0`.
 */
export const featureBitsLaunchPart: LaunchPartDefinition = {
  id: 'core:feature-bits',
  order: 2,
  contribute() {
    const env = featureCapabilityEnv({ env: process.env });
    return Object.keys(env).length > 0 ? { env } : undefined;
  },
};

export const BUILT_IN_LAUNCH_PARTS: readonly LaunchPartDefinition[] = [
  coreSessionCredentialLaunchPart,
  featureBitsLaunchPart,
  artifactsLaunchPart,
];

/** Register the built-in launch parts. A second call registers the same objects, which the registry ignores. */
export function registerBuiltInLaunchParts(): void {
  for (const part of BUILT_IN_LAUNCH_PARTS) registerLaunchPart(part);
}

/** Seal after every built-in and extension registration at the boot boundary. */
export function sealBuiltInLaunchParts(): void {
  sealLaunchParts();
}
