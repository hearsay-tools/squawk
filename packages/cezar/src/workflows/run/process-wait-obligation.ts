import { doneErrorMessage } from '../../ci-wait/errors.ts';
import type { CompletionObligationDefinition } from '../../core/completion-obligation-registry.ts';
import { waitSelectors } from './wait-kinds.ts';

/** Core owns this kind, so its records read the same before the wait kinds seal. */
const processWaits = waitSelectors('process');

/** Core completion obligation refusing `squawk_done` (`process_wait_active`) while the run waits for
 *  its own background command (hearsay-tools/squawk#5846): the done would cancel that wait, and
 *  nothing would wake the agent when the command ends. It holds on every workflow step, because a
 *  finished step closes the session too, and each time the agent calls, until the wait settles or
 *  is cancelled. Human Finish passes. */
export const processWaitCompletionObligation: CompletionObligationDefinition = {
  id: 'core:process-wait-active',
  order: 5,
  bypassOnHumanFinish: true,
  requiresSessionCredential: false,
  evaluate({ run }) {
    if (processWaits.selectOpen(run.waits ?? []).length === 0) return undefined;
    return { code: 'process_wait_active', message: doneErrorMessage('process_wait_active') };
  },
};
