import { fileURLToPath } from 'node:url';
import { productEnv } from '../../core/product-env.ts';
import { RUNNER_FACTS } from '../../core/runner-facts.ts';
import { isRegisteredRunner, runnersSealed } from '../../core/runner-registry.ts';
import type { LaunchPartDefinition, LaunchRunSnapshot } from '../../plugin/index.ts';

const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;

function bundledMessageInvocation(): string {
  const source = import.meta.url.endsWith('.ts');
  const entry = fileURLToPath(new URL(source ? '../../index.ts' : '../../index.js', import.meta.url));
  return [process.execPath, ...(source ? ['--import', import.meta.resolve('tsx')] : []), entry].map(quote).join(' ') + ' message';
}

function nativeSubagentsEnabled(runner: string | undefined): boolean {
  if (!runner || !runnersSealed() || !isRegisteredRunner(runner)) return true;
  return RUNNER_FACTS[runner]?.nativeSubagents !== 'none';
}

/** Render task-conversation instructions for a launched session. */
export function conversationsInstructions(run: LaunchRunSnapshot, runner: string | undefined, hasToken: boolean): string {
  const messaging = bundledMessageInvocation();
  const allowNativeSubagents = nativeSubagentsEnabled(runner ?? run.runner);
  if (!hasToken) {
    return `Task messaging is off for this task. No agent channel to another task exists: tell the user instead.`;
  }
  const channel = [
    ...(allowNativeSubagents ? [`You may message your own native subagents with your runner's tools.`] : []),
    `Reach another Squawk task only through ${messaging}; never use your runner's native tools for that.`,
  ].join(' ');
  const peerSwitchNote = run.delegationRole !== 'worker' && !run.allowMessaging
    ? [`Task messaging is off for this task: you cannot list, message or wait on peer tasks; a human can turn it on in the task menu. Messages with your own workers, and replies to peer requests accepted earlier, still work.`]
    : [];
  return [
    ...peerSwitchNote,
    `For task conversations, use ${messaging}. Root tasks can message peer root tasks in the same project and their owned workers; a worker may address only its parent and a worker it started. Workers cannot message peers. Use ${messaging} tasks [--all] [--offset <n>] to discover peers (32 per page); workers cannot list peers. Peer review/terminal tasks need their human to continue them; messages never resume a peer.`,
    `Use ${messaging} request <recipient-run-id> '<text>' --id <message-UUID> to request an explicit reply; use ${messaging} progress <recipient-run-id> '<text>' --id <message-UUID> for an update without an obligation.`,
    `Use ${messaging} follow-up <recipient-run-id> '<text>' --id <message-UUID> --request-id <request-UUID> to clarify your request, or ${messaging} reply <recipient-run-id> '<text>' --id <message-UUID> --request-id <request-UUID> to answer an incoming request. Legacy routed questions still accept ${messaging} reply.`,
    `A request's ID is its message ID. Reuse a message ID only for an exact retry, including timeout; changed payloads are rejected.`,
    `Messages reach the recipient's live session as soon as they are accepted, including mid-turn; they are read at its next model step. ${messaging} inbox remains a fallback read during an active turn; it acknowledges only the messages it returns. Use ${messaging} conversation <recipient-run-id> [--before <cursor>] for history or investigation; it does not acknowledge messages.`,
    `Use ${messaging} cancel-request <request-UUID> to cancel your obligation, and ${messaging} wait --request <request-UUID> [--request <another-UUID>] --mode <one|any|all> --timeout-seconds <1-7200> (or squawk_wait with kind "request") to register a request wait.`,
    `A root task that waits for a peer to write uses ${messaging} wait --peer <task-id> [--peer <another-task-id>] --timeout-seconds <1-7200> (or task_wait, which holds up to 25 seconds and returns inline on a match so you can keep working, or parks with parked: true — end your turn only when parked): a message from a named peer, or that peer settling, resolves it; workers cannot register it.`,
    `Request and peer wait deadlines accept 1–7200 seconds and default to 600 seconds. Several waits can be open at once (workers, peers, CI, timers); messages wake you and close no wait, except a named peer's message to a peer wait; ${messaging} cancel-wait <wait-id> stops one wait without cancelling requests or work. Messages wake you and close no wait.`,
    `A message does not resolve a pending request: only its reply does. A reply after deadline expiry amends timed-out to replied-late without reopening the obligation. Ordinary requests to review/terminal recipients return not-delivered and exit 1. Each keeps its own ID and request outcome; receipts report queued, delivered and consumed separately.`,
    `At most 100,000 characters per message, 32 undelivered inputs per recipient, 1,024 active family messages, and 32 pending requests. Peer messages that start a new turn charge the automatic-wake budget (40 turns); steering inside a running turn and family messages do not charge.`,
    channel,
  ].join(' ');
}

/** Bundled conversations prompt launch part (`order: 25`, right after `workers` at `20`). */
export const conversationsLaunchPart: LaunchPartDefinition = {
  id: 'conversations',
  order: 25,
  contribute(context) {
    const run = context.run;
    if (!run || run.delegationRole === 'invalid') return undefined;
    const url = productEnv('DELEGATION_URL', context.env);
    if (!url) return undefined;
    const hasToken = Boolean(productEnv('DELEGATION_TOKEN', context.env));
    return { prompt: conversationsInstructions(run, context.runner ?? run.runner, hasToken) };
  },
};
