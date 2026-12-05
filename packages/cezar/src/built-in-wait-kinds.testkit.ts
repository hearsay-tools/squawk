import { registerBuiltInWaitKinds, sealBuiltInWaitKinds } from './built-in-wait-kinds.ts';
import { completionObligationsSealed, sealCompletionObligations } from './core/completion-obligation-registry.ts';
import { familyReconcileParticipantsSealed, sealFamilyReconcileParticipants } from './core/family-reconcile-registry.ts';

registerBuiltInWaitKinds();
sealBuiltInWaitKinds();
if (!completionObligationsSealed()) sealCompletionObligations();
if (!familyReconcileParticipantsSealed()) sealFamilyReconcileParticipants();
