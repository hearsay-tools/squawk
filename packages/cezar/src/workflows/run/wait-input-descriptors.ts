import { builtInSquawkWaitRequestSchema } from '@open-mercato/cezar-contract/wait-tools';
import { z } from 'zod';
import type { WaitInputDescriptor } from './wait-kind-registry.ts';
import { cliCommandAdvertised } from '../../core/cli-registry.ts';

/** The process-wait fields name `hsq job` only while that command can run here; without the jobs
 *  feature they name only the agent's own exit file (spec 2026-11-26-launch-slot-and-bundled-jobs). */
const jobs = () => cliCommandAdvertised('job');

const descriptions: Record<string, string> = {
  operation_id: 'Optional retry identity. Reuse it with exactly the same arguments after an unknown outcome; never use it for a different registration.',
  pr: 'kind "pr": the HTTPS pull request URL.',
  until: 'kind "pr" (one-shot): "checks" (default) watches checks; "merge" waits for merge or closure and ignores queue removal. For standing PR supervision (checks, feedback, merge blocks, conflicts, head changes), pass `watch` instead. Only "merged" confirms success.',
  wake_on_conflict: 'kind "pr" (one-shot): Default true for "checks" and "merge". Set false when your work depends on another PR merging and you want to ignore its conflicts. With "checks", a conflicting PR may have no checks, ending as no_checks or deadline.',
  checks: 'kind "pr" with until "checks" (one-shot; for standing watch use `watch.checks`): "required" (default) waits on the checks GitHub requires for this PR (branch protection or rulesets) and takes the outcome from them; with no required check on the PR it waits on every check, and the result says so. A check the base branch requires that has not started on the head keeps either mode waiting. "all" waits on every check. The result names each check outside the scope that is still pending or failed.',
  head_sha: 'kind "pr": optional. Right after you push, pass the pushed commit (`git rev-parse HEAD`): the wait watches it while GitHub still shows the previous head, for up to 60 seconds.',
  watch: 'kind "pr": Standing PR Watch upsert (`{ wake_on, checks?, seen? }`). Maintains one chained poll-only watch per (task, PR) across turns without holding conversation input, an agent slot past idle timeout, or a CI watcher permit. `wake_on` accepts any non-empty unique subset of "checks_settled", "check_failed", "feedback", "merge_blocked", "conflict", "head_changed" ("merged" and "closed" are always active and end the watch). Pass `seen` with the delivered snapshot `cursor` token (and/or comma-separated node IDs of replies/comments you posted) to acknowledge feedback.',
  request_ids: 'kind "request": the requests you sent, to a worker, your parent or a peer task, to wait for a reply to (1–32 unique ids).',
  mode: 'kind "request": "any" wakes you when one selected id matches (default), "all" when every one has, "one" takes exactly one id.',
  timeout_seconds: 'The deadline in seconds. kind "pr": 1–7200, default 1800; a standing watch (`watch`) never wakes on it and ends only on a trigger, merge, close, error or its 7-day limit. kind "request": 1–7200, default 600 (the default shown is the pr one). kind "process": 1–7200, default 1800.',
  seconds: 'kind "timer": seconds until the wake (60–7200).',
  get pid() {
    return jobs() ? 'kind "process": the PID of the background command: the `pid` the job start command printed.'
      : 'kind "process": the PID of the background command.';
  },
  get exit_file() {
    return `kind "process": optional. ${jobs() ? 'The `exitFile` that `hsq job start` printed for this `pid`, in any `--dir`, or a' : 'A'} file that your own wrapper writes the exit code to, in $TMPDIR or the worktree, with a new name for each command. Leave it out for a command that is already running or that writes its status file somewhere else.`;
  },
  note: 'kind "timer" or "process": what to re-check, handed back to you at the wake.',
};
const kindDescriptions = '"pr" waits for a GitHub pull request: a standing watch (`watch`), or one-shot checks/merge (`until`); "request" waits for replies to requests you sent; "timer" wakes you after `seconds`; "process" wakes you when a background command ends.'.split('; ');

/** Built-in request order and shared-field precedence stay identical to the shipped schema. */
export function builtInWaitInputs(kind: string): WaitInputDescriptor[] {
  return builtInSquawkWaitRequestSchema.options.flatMap((schema, order) => {
    const requestKind = schema.shape.kind.value;
    if (requestKind !== kind) return [];
    const properties = z.toJSONSchema(schema, { io: 'input' }).properties ?? {};
    return [{ kind: requestKind, order, inputSchema: schema, properties, descriptions, description: kindDescriptions[order]! }];
  });
}
