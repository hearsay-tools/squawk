import { registerBuiltInWaitKinds, sealBuiltInWaitKinds } from './built-in-wait-kinds.ts';
import { completionObligationsSealed, sealCompletionObligations } from './core/completion-obligation-registry.ts';
import { familyReconcileParticipantsSealed, sealFamilyReconcileParticipants } from './core/family-reconcile-registry.ts';
import { cardKindsSealed, registerBuiltInCardKinds, sealCardKinds } from './core/card-kind-registry.ts';

registerBuiltInWaitKinds();
sealBuiltInWaitKinds();
if (!completionObligationsSealed()) sealCompletionObligations();
if (!familyReconcileParticipantsSealed()) sealFamilyReconcileParticipants();
if (!cardKindsSealed()) {
  registerBuiltInCardKinds();
  sealCardKinds();
}
