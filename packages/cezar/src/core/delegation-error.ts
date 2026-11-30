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
 *  `cezar_wait` tells it apart by this class, never by its text. */
export class MessagingOffError extends DelegationPolicyError {
  constructor() { super('incompatible_state', MESSAGING_OFF); }
}
