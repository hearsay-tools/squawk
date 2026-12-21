import type { UiEvent } from './ui-events.ts';
import type { DriveSeamOptions } from './harness-parity-core.testkit.ts';
import { seamEventLog } from './seam-event-log.testkit.ts';
/** Unset grants leave native approvals to the caller. Restricting grants answer from policy:
 *  `driveSeam` options that allow each permission card once it arrives, until the first turn end or error. */
export function allowProbePermissions(): DriveSeamOptions {
  const log = seamEventLog();
  return log.drive({
    whileOpen: async (session, { v1, v2 }) => {
      const answered = new Set<string>();
      const unanswered = () => v2.filter((event): event is Extract<UiEvent, { type: 'permission.requested' }> =>
        event.type === 'permission.requested' && !answered.has(event.requestId));
      const ended = () => v1.some(event => event.type === 'turn-end' || event.type === 'error');
      for (;;) {
        // Answer outside the runner's event callback, as a caller does.
        await log.until(() => unanswered().length > 0 || ended());
        for (const event of unanswered()) {
          answered.add(event.requestId);
          const option = event.options.find(option => option.kind === 'allow_once');
          if (option) session.respondPermission?.(event.requestId, option.id);
        }
        if (ended()) return;
      }
    },
  });
}
export function policyResponses(recording: readonly string[]): string[] {
  const answers = new Map<string, string>();
  for (const line of recording) {
    const frame = JSON.parse(line);
    if (typeof frame.id === 'string' && frame.id.startsWith('policy-') && frame.result?.outcome) answers.set(frame.id, frame.result.outcome.optionId ?? 'cancelled');
  }
  return [...answers.values()];
}
