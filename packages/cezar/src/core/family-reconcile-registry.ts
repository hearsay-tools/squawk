/**
 * Process-wide sealed family-reconcile participant registry (spec 2026-12-03-task-actors Decision 4
 * and spec 2026-12-03-task-supervisor P6 / S7).
 *
 * Bundled features (such as `features/conversations/`) register per-project reconcile participants
 * here instead of attaching through `DelegationController`. `RunManager` attaches every registered
 * participant to its `FamilyReconciler` on construction and disposes them on `RunManager.dispose()`.
 * When sealed with none, `FamilyReconciler` runs core reconciliation alone.
 */
import type { RunStore } from '../runs/store.ts';
import type { FamilyReconcileParticipant } from '../workflows/run/family-reconciler.ts';
import { createKeyedRegistry } from './registry.ts';

/** Narrow per-project host passed to a registered family-reconcile participant. */
export interface FamilyReconcileProject {
  readonly store: RunStore;
  reconcileWorkerWaits(familyRootId?: string): void;
}

/** One attached participant instance and its optional disposal callback. */
export interface FamilyReconcileParticipantHandle {
  readonly participant: FamilyReconcileParticipant;
  dispose?(): void;
}

export interface FamilyReconcileParticipantDefinition {
  readonly id: string;
  create(project: FamilyReconcileProject): FamilyReconcileParticipantHandle;
}

const participants = createKeyedRegistry<string, FamilyReconcileParticipantDefinition>({
  name: 'Family reconcile participants',
  bootHint: 'register every family reconcile participant, then call sealFamilyReconcileParticipants() at the runtime boot boundary (boot.ts), or import a testkit that seals it.',
});

function checkShape(definition: FamilyReconcileParticipantDefinition): void {
  if (typeof definition !== 'object' || definition === null) {
    throw new Error('Family reconcile participants: a participant definition must be an object.');
  }
  if (typeof definition.id !== 'string' || definition.id.length === 0) {
    throw new Error(`Family reconcile participants: invalid id ${JSON.stringify(definition.id)}.`);
  }
  if (typeof definition.create !== 'function') {
    throw new Error(`Family reconcile participants: '${definition.id}' needs a create function.`);
  }
}

/** Throws what `registerFamilyReconcileParticipant` would throw, without writing. */
export function checkFamilyReconcileParticipantRegistration(definition: FamilyReconcileParticipantDefinition): void {
  checkShape(definition);
  participants.check(definition.id, definition);
}

export function registerFamilyReconcileParticipant(definition: FamilyReconcileParticipantDefinition): void {
  checkShape(definition);
  participants.register(definition.id, definition);
}

export function sealFamilyReconcileParticipants(): void { participants.seal(); }

/** Whether the registry is sealed. Never throws. */
export function familyReconcileParticipantsSealed(): boolean { return participants.isSealed(); }

/** Registered family-reconcile participant definitions in registration order. Throws until sealed. */
export function registeredFamilyReconcileParticipants(): FamilyReconcileParticipantDefinition[] {
  return participants.values();
}
