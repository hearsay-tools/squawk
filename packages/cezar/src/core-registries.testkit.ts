import './core-tools.testkit.ts';
import { sealRunSlots } from './runs/removal-slots.ts';
import { activityRequestReadersSealed, sealActivityRequestReaders } from './core/activity-requests-registry.ts';
import { cardKindsSealed, sealCardKinds } from './core/card-kind-registry.ts';
import { registerBuiltInCardKinds } from './core/manual-card.ts';
import { registerQuestionCardKind } from './core/question-card.ts';
import { sealCapabilities } from './core/capability-registry.ts';
import { completionObligationsSealed, sealCompletionObligations } from './core/completion-obligation-registry.ts';
import { executionProvidersSealed, sealExecutionProviders } from './core/execution-policy-registry.ts';
import { familyReconcileParticipantsSealed, sealFamilyReconcileParticipants } from './core/family-reconcile-registry.ts';
import { sealSessionRoutes, sessionRoutesSealed } from './core/session-route-registry.ts';
import { sealTaskSpawnGates, taskSpawnGatesSealed } from './core/task-spawn-registry.ts';
import { forgesSealed, sealForges } from './core/forge-registry.ts';
import { sealTaskFileKinds, taskFileKindsSealed } from './task-files/kind.ts';
import { launchPartsSealed, registerLaunchPart, sealLaunchParts } from './core/launch-registry.ts';
import { coreSessionCredentialLaunchPart } from './core/session-credential-launch-part.ts';
import { liveTopicsSealed, sealLiveTopics } from './core/live-topic-registry.ts';
import { sealServerHooks } from './core/server-hook-registry.ts';
import { sealWaitKinds } from './workflows/run/wait-kind-registry.ts';
import { registerCoreWaitKinds, registerSubagentWaitKind } from './workflows/run/wait-kinds.ts';
import { registerCoreCompletionObligations } from './workflows/run/card-barrier.ts';
import { registerBuiltInStepKinds, sealBuiltInStepKinds } from './workflows/step-kind-registry.ts';

// Registers and seals only core test registries (core tools, core and subagent wait kinds,
// built-in step kinds, minimal removal slots and no launch parts) without pulling feature registries
// (preview, automations, PR waits, worker waits, delegation, the built-in launch parts or forges).
// Tests that also exercise feature registries import their feature testkit before this module;
// repeated registration of the same core entries is idempotent even after sealing.
registerCoreWaitKinds();
registerSubagentWaitKind();
sealWaitKinds();

registerBuiltInStepKinds();
sealBuiltInStepKinds();

sealRunSlots();

if (!launchPartsSealed()) {
  registerLaunchPart(coreSessionCredentialLaunchPart);
  sealLaunchParts();
}

sealServerHooks();

if (!liveTopicsSealed()) sealLiveTopics();

sealCapabilities();

// No forge: a test that needs the GitHub forge imports `features/github/built-in-forges.testkit.ts` first.
if (!forgesSealed()) sealForges();

if (!completionObligationsSealed()) {
  registerCoreCompletionObligations();
  sealCompletionObligations();
}

if (!executionProvidersSealed()) sealExecutionProviders();

if (!taskSpawnGatesSealed()) sealTaskSpawnGates();

if (!activityRequestReadersSealed()) sealActivityRequestReaders();

if (!sessionRoutesSealed()) sealSessionRoutes();

if (!familyReconcileParticipantsSealed()) sealFamilyReconcileParticipants();

if (!taskFileKindsSealed()) sealTaskFileKinds();

if (!cardKindsSealed()) {
  registerBuiltInCardKinds();
  registerQuestionCardKind();
  sealCardKinds();
}
