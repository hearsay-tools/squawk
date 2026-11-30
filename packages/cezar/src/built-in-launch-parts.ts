/**
 * The launch parts that ship with Squawk (spec 2026-11-26-launch-slot-and-bundled-jobs § 2).
 * Each feature adds its system-prompt part, and artifacts its env, through the public launch
 * slot. Their orders keep the default system prompt byte for byte.
 */
import { artifactInstructions, provisionArtifactDirectory } from './task-files/lifecycle.ts';
import { productEnvEntries } from './core/product-env.ts';
import { registerLaunchPart, sealLaunchParts, type LaunchPartDefinition } from './core/launch-registry.ts';

/** The run's artifact directory as env, and the artifact contract. */
export const artifactsLaunchPart: LaunchPartDefinition = {
  id: 'artifacts',
  order: 30,
  contribute({ dataDir, runId }) {
    const directory = provisionArtifactDirectory(dataDir, runId);
    return { env: productEnvEntries('ARTIFACTS_DIR', directory), prompt: artifactInstructions(directory) };
  },
};

export const BUILT_IN_LAUNCH_PARTS: readonly LaunchPartDefinition[] = [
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
