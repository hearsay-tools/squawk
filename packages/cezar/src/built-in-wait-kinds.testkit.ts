import { registerBuiltInWaitKinds, sealBuiltInWaitKinds } from './built-in-wait-kinds.ts';
import { cardKindsSealed, sealCardKinds } from './core/card-kind-registry.ts';
import { registerBuiltInCardKinds } from './core/manual-card.ts';
import { completionObligationsSealed, sealCompletionObligations } from './core/completion-obligation-registry.ts';
import { familyReconcileParticipantsSealed, sealFamilyReconcileParticipants } from './core/family-reconcile-registry.ts';

registerBuiltInWaitKinds();
sealBuiltInWaitKinds();
if (!cardKindsSealed()) {
  registerBuiltInCardKinds();
  sealCardKinds();
}
if (!completionObligationsSealed()) sealCompletionObligations();
if (!familyReconcileParticipantsSealed()) sealFamilyReconcileParticipants();
