import { completionObligationsSealed, sealCompletionObligations } from '../../core/completion-obligation-registry.ts';
import { registerDelegationCompletionObligations } from './completion-obligations.ts';

if (!completionObligationsSealed()) {
  registerDelegationCompletionObligations();
  sealCompletionObligations();
}
