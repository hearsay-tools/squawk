import { builtInSquawkWaitRequestSchema } from '@open-mercato/cezar-contract/wait-tools';
import { z } from 'zod';
import { prLifecycle, type WaitInputDescriptor } from './wait-kind-registry.ts';
import { cliCommandAdvertised } from '../../core/cli-registry.ts';

/** The process-wait fields name `hsq job` only while that command can run here; without the jobs
 *  feature they name only the agent's own exit file (spec 2026-11-26-launch-slot-and-bundled-jobs). */
const jobs = () => cliCommandAdvertised('job');

const descriptions: Record<string, string> = {
  operation_id: 'Optional retry identity. Reuse it with exactly the same arguments after an unknown outcome; never use it for a different registration.',
  request_ids: 'kind "request": the requests you sent, to a worker, your parent or a peer task, to wait for a reply to (1–32 unique ids).',
  mode: 'kind "request": "any" wakes you when one selected id matches (default), "all" when every one has, "one" takes exactly one id.',
  get timeout_seconds() {
    return prLifecycle()?.guidance.timeout ?? 'The deadline in seconds. kind "request": 1–7200, default 600. kind "process": 1–7200, default 1800.';
  },
  seconds: 'kind "timer": seconds until the wake (60–604800, 7 days). Over 7200 the session closes while the timer runs, and the wake reopens the same conversation.',
  close_session: 'kind "timer": true lets the session close during a timer of up to 7200 seconds, which frees its agent slot. Leave it out while a command you started in this session still runs.',
  get pid() {
    return jobs() ? 'kind "process": the PID of the background command: the `pid` the job start command printed.'
      : 'kind "process": the PID of the background command.';
  },
  get exit_file() {
    return `kind "process": optional. ${jobs() ? 'The `exitFile` that `hsq job start` printed for this `pid`, in any `--dir`, or a' : 'A'} file that your own wrapper writes the exit code to, in $TMPDIR or the worktree, with a new name for each command. Leave it out for a command that is already running or that writes its status file somewhere else.`;
  },
  note: 'Any kind: what to do or re-check at the wake, handed back to you there. When a call repeats an open wait on the same target, another note replaces its note and no note keeps it. A timer with another note is another timer.',
};
const kindDescriptions: Record<string, string> = {
  request: '"request" waits for replies to requests you sent',
  timer: '"timer" wakes you after `seconds`',
  process: '"process" wakes you when a background command ends.',
};

/** Built-in request order and shared-field precedence stay identical to the shipped schema. */
export function builtInWaitInputs(kind: string, help?: { description: string; fields: Record<string, string> }): WaitInputDescriptor[] {
  return builtInSquawkWaitRequestSchema.options.flatMap((schema, order) => {
    const requestKind = schema.shape.kind.value;
    if (requestKind !== kind) return [];
    const properties = z.toJSONSchema(schema, { io: 'input' }).properties ?? {};
    return [{ kind: requestKind, order, inputSchema: schema, properties, descriptions: help ? { operation_id: descriptions.operation_id!, ...help.fields } : descriptions, description: help?.description ?? kindDescriptions[kind]! }];
  });
}
