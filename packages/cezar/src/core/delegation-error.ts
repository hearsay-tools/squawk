import { ZodError } from 'zod';
import type { DelegationErrorResponse, ModelChoices } from '@open-mercato/cezar-contract';

export class DelegationPolicyError extends Error {
  constructor(readonly code: DelegationErrorResponse['code'], message: string, readonly modelChoices?: ModelChoices) {
    super(message);
    this.name = 'DelegationPolicyError';
  }
}

/** Task access (hearsay-tools/cezarion#2784): the human's per-task switches, read at every call. */
export const MESSAGING_OFF = 'Task messaging is off for this task. A human can turn it on in the task menu.';
/** The messaging-off refusal. The CLI still answers `incompatible_state` with MESSAGING_OFF;
 *  `squawk_wait` tells it apart by this class, never by its text. */
export class MessagingOffError extends DelegationPolicyError {
  constructor() { super('incompatible_state', MESSAGING_OFF); }
}

/** Map a policy, conflict, or validation error into a bounded HTTP response for task-actor and delegation routes. */
export function delegationFailure(error: unknown) {
  // A run read from `.ai/squawk/` names that path and the binary that migrated the project.
  const fallback = error instanceof Error && error.name === 'RunWriteRefusedError'
    && 'ownership' in error && (error as { ownership?: unknown }).ownership === 'fallback';
  const deadlineConflict = error instanceof Error
    && (error.name === 'WaitDeadlineConflict' || ('code' in error && (error as { code?: unknown }).code === 'duplicate_deadline' && 'retainedWait' in error));
  const known = error instanceof DelegationPolicyError ? error : deadlineConflict || fallback
    ? new DelegationPolicyError('incompatible_state', (error as Error).message) : error instanceof ZodError
    ? new DelegationPolicyError('invalid_input', 'Invalid delegation input')
    : new DelegationPolicyError('incompatible_state', 'Delegation operation could not be completed');
  const status = known.code === 'unauthenticated' ? 401 : known.code === 'denied_scope' ? 403
    : known.code === 'invalid_input' || known.code === 'invalid_baseline' ? 400
    : known.code === 'unavailable_transport' ? 503 : 409;
  return { body: { code: known.code, error: known.message.slice(0, 2_000), ...(known.modelChoices ? { modelChoices: known.modelChoices } : {}) }, status } as const;
}
