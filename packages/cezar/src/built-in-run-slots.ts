import { registerRunSlots, sealRunSlots, type RunSlots } from './runs/removal-slots.ts';
import { autosaveDeletionGate, autosaveRemovalCleanup } from './autosave-removal-slots.ts';
import { taskFilesRemovalCleanup } from './task-files/removal-slot.ts';
import { registerTaskFileKind, sealTaskFileKinds } from './task-files/kind.ts';
import { artifactKind } from './task-files/artifact-kind.ts';
import { taskResultPreparation } from './runs/task-result-preparation.ts';

/** The removal slots that ship with Squawk, in the order each path asks them. */
export const BUILT_IN_RUN_SLOTS: RunSlots = {
  gates: [autosaveDeletionGate],
  preparations: [taskResultPreparation],
  cleanups: [taskFilesRemovalCleanup, autosaveRemovalCleanup],
};

/**
 * Register the built-in task file kinds and removal slots. Each process entry calls it once,
 * beside the bundled runner load, before it can delete, reclaim or archive a run. A second call
 * registers the same objects again, which the registries ignore.
 */
export function registerBuiltInRunSlots(): void {
  registerTaskFileKind(artifactKind);
  registerRunSlots(BUILT_IN_RUN_SLOTS);
}

/** Seal after every built-in and extension registration at the boot boundary. */
export function sealBuiltInRunSlots(): void {
  sealTaskFileKinds();
  sealRunSlots();
}
