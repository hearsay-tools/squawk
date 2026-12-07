import { registerBuiltInWaitKinds, sealBuiltInWaitKinds } from './built-in-wait-kinds.ts';
import { completionObligationsSealed, sealCompletionObligations } from './core/completion-obligation-registry.ts';
import { registerCoreCompletionObligations } from './workflows/run/card-barrier.ts';
import { familyReconcileParticipantsSealed, sealFamilyReconcileParticipants } from './core/family-reconcile-registry.ts';

registerBuiltInWaitKinds();
sealBuiltInWaitKinds();
if (!completionObligationsSealed()) {
  registerCoreCompletionObligations();
  sealCompletionObligations();
}
if (!familyReconcileParticipantsSealed()) sealFamilyReconcileParticipants();
