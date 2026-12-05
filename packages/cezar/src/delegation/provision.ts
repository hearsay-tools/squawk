import { workersAllowed } from '@open-mercato/cezar-contract/task-options';
import { commandText } from '../home/command.ts';
import { productEnv } from '../core/product-env.ts';
import { RUNNER_FACTS } from '../core/runner-facts.ts';
import { isRegisteredRunner, runnersSealed } from '../core/runner-registry.ts';
import { registerAgentTool } from '../ci-wait/tool-registry.ts';
import { registerTaskSpawnGate, type TaskSpawnGateDefinition } from '../core/task-spawn-registry.ts';
import { sessionTaskStartAgentTool } from '../task-cli/task-tools.ts';
import type { LaunchPartDefinition, LaunchRunSnapshot } from '../plugin/index.ts';
import type { RunManager } from '../workflows/run.ts';
import { fileURLToPath } from 'node:url';
import { CredentialRegistry } from '../core/session-credentials.ts';
import { attachLaunchSession, type CoreSessionController } from '../core/session-controller.ts';
import { DelegationService, type DelegationProject, type WorkerCleanupFactory } from './service.ts';
import { WORKERS_OFF } from './policy.ts';
import { workerContextTask } from './context.ts';
import { workerWorkspacePort, workspaceKind, workspaceKinds } from './workspace-kinds.ts';
import { createDelegationRoutes, DELEGATION_ROUTE_PREFIX } from './routes.ts';
import { attachConversationReconciler } from './conversation-reconciler.ts';
import { startSessionTransport, type SessionTransport } from '../core/session-transport.ts';

const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
export function bundledWorkerInvocation(command: 'worker' | 'discover' | 'message' = 'worker'): string {
  // Source-mode dev uses this checkout's loader; a published installation needs only Node.
  const source = import.meta.url.endsWith('.ts');
  const entry = fileURLToPath(new URL(source ? '../index.ts' : '../index.js', import.meta.url));
  return [process.execPath, ...(source ? ['--import', import.meta.resolve('tsx')] : []), entry].map(quote).join(' ') + ` ${command}`;
}

function nativeSubagentsEnabled(runner: string | undefined): boolean {
  if (!runner || !runnersSealed() || !isRegisteredRunner(runner)) return true;
  return RUNNER_FACTS[runner]?.nativeSubagents !== 'none';
}

function nativeSubagentCopy(allow: boolean, messaging: string) {
  const only = allow
    ? `You may use native subagents and message them with your runner's tools. No agent channel to another task exists: tell the user instead.`
    : `No agent channel to another task exists: tell the user instead.`;
  const channel = [
    ...(allow ? [`You may message your own native subagents with your runner's tools.`] : []),
    `Reach another Squawk task only through ${messaging}; never use your runner's native tools for that.`,
  ].join(' ');
  return { only, channel };
}

function workerSessionInstructions(run: LaunchRunSnapshot, invocation: string, conversationGuidance: string, allowNativeSubagents: boolean, subagentMessaging: string): string {
  const notice = run.delegationRole === 'worker' && run.workspace ? workspaceKind(run.workspace).workerNotice : undefined;
  return [
    `You are an owned Squawk worker. Your parent run ID is ${run.supervisorRunId}.`,
    ...(notice ? [notice] : []),
    conversationGuidance,
    `${run.maySpawn ? `You may start one shared-workspace Squawk worker at a time; destroy it before you start the next. Run ${invocation} spawn --help first.` : `You cannot spawn Squawk workers.`} You cannot control peers, merge automatically, or accept your own review.`,
    commandText(`Follow your assigned task and selected input context. Ask your parent with cez message request, or raise a question with squawk_ask to notify your parent. Do not wait for a human when your parent can decide.`),
    ...(allowNativeSubagents ? [`You may use native subagents for research, code reading and focused analysis.`] : []),
    subagentMessaging,
    `Commit reviewed work before your parent deliberately integrates it; report the summary, commits, tests and remaining concerns.`,
    `When you park before finishing while your parent waits on you, Squawk tells your parent what you wait on and quotes your last message: end such a turn by saying what you wait on and what you have done.`,
  ].join(' ');
}

function conversationGuidanceText(invocation: string, messaging: string): string {
  return [
    `For task conversations, use ${messaging}. Root tasks can message peer root tasks in the same project and their owned workers; a worker may address only its parent and a worker it started. Use ${messaging} tasks [--all] [--offset <n>] to discover peers (32 per page); workers cannot list peers. Peer review/terminal tasks need their human to continue them; messages never resume a peer.`,
    `Use ${messaging} request <recipient-run-id> '<text>' --id <message-UUID> to request an explicit reply; use ${messaging} progress <recipient-run-id> '<text>' --id <message-UUID> for an update without an obligation.`,
    `Use ${messaging} follow-up <recipient-run-id> '<text>' --id <message-UUID> --request-id <request-UUID> to clarify your request, or ${messaging} reply <recipient-run-id> '<text>' --id <message-UUID> --request-id <request-UUID> to answer an incoming request.`,
    `A request's ID is its message ID. Reuse a message ID only for an exact retry, including timeout; changed payloads are rejected.`,
    `Messages reach the recipient's live session as soon as they are accepted, including mid-turn; they are read at its next model step. ${messaging} inbox remains a fallback read during an active turn; it acknowledges only the messages it returns. Use ${messaging} conversation <recipient-run-id> [--before <cursor>] for history or investigation; it does not acknowledge messages.`,
    `Use ${messaging} conversation <recipient-run-id> [--before <cursor>] to inspect messages/outcomes, ${messaging} cancel-request <request-UUID> to cancel your obligation, and ${messaging} wait --request <request-UUID> [--request <another-UUID>] --mode <one|any|all> --timeout-seconds <1-7200> (or squawk_wait with kind "request") to register a request wait.`,
    `A root task that waits for a peer to write uses ${messaging} wait --peer <task-id> [--peer <another-task-id>] --timeout-seconds <1-7200> (or task_wait, which holds up to 25 seconds and returns inline on a match so you can keep working, or parks with parked: true — end your turn only when parked): a message from a named peer, or that peer settling, resolves it; workers cannot register it.`,
    `Worker, request and peer wait deadlines and ordinary request deadlines accept 1–7200 seconds and default to 600 seconds. Put the request deadline in the first line of a coordinator request. Empty dependency-deadline wakes cost no automatic-wake budget; explicit timers and native-subagent safety deadlines retain their charge. Several waits can be open at once (workers, peers, CI, timers); messages wake you and close no wait, except a named peer's message to a peer wait; ${messaging} cancel-wait <wait-id> stops one wait without cancelling requests or work.`,
    `Wait returns immediately: end your turn to release capacity; Messages wake you and close no wait; end the turn again to keep waiting. A message does not resolve a pending request: only its reply does.`,
    `Acceptance, provider delivery, explicit reply, and task completion are distinct. Only reply resolves a request as replied; a reply after deadline expiry amends timed-out to replied-late without reopening the obligation; other settled outcomes stay unchanged.`,
    `Parents can resume their settled done/review/failed/cancelled or held (usage-limit/provider-error) worker by sending a new instruction with ${invocation} resume <worker-id> '<instruction>' --id <new-message-UUID> [--timeout-seconds <1-86400>] [--model <model>] [--effort <low|medium|high|xhigh|max|auto>]. Optional --model and --effort switch the worker's model or effort on its existing runner (--effort auto clears the effort pin). A resume request stays pending until reply, lifecycle settlement or its deadline (default 600 seconds, maximum 86400 seconds / 24 hours); set e.g. --timeout-seconds 7200 for a two-hour review round. Extended deadlines and model/effort overrides require actually resuming a settled or held worker; active workers accept at most 7200 seconds. A worker wait has its own deadline and never extends the request. Exact retries never create another continuation.`,
    `Ordinary requests to review/terminal recipients return not-delivered with a reason and next command, and exit 1. Changing a rejected send requires a new message ID. Workers cannot resume parents; stopped/destroyed workers need a new worker. Messages never answer a human's question; answer supervised task questions with ${invocation} answer <worker-id> --ask <askSeq> '<answer>' (legacy routed questions still accept ${messaging} reply).`,
    `Pending conversations are submitted together within a 100,000-character batch limit. Each keeps its own ID and request outcome; receipts report queued, delivered and consumed separately. A wait refusal explains why; successful registration parks only when you end your turn.`,
    `At most 100,000 characters per message, 32 undelivered inputs per recipient, 1,024 active family messages, and 32 pending requests. Send results and message tasks report this load as capacity, with a warning at 75 %. Peer messages count toward the ledger and recipient input caps. A peer message that starts a new turn charges the automatic-wake budget (40 turns); when spent, messages stay queued until the human resets it. Steering inside a running turn and family messages do not charge.`,
    `Controller persistence prevents duplicate queue entries; a crash between provider acceptance and its delivery checkpoint can still make delivery ambiguous.`,
    `Credentials stay in the environment: never read, echo, forward, or persist them.`,
  ].join(' ');
}

function rootSessionInstructions(
  run: LaunchRunSnapshot,
  invocation: string,
  messaging: string,
  conversationGuidance: string,
  allowNativeSubagents: boolean,
  subagentMessaging: string,
): string {
  /** What the task may do only to workers it started itself: both the workers-on and the workers-off prompt say it. */
  const ownWorkersOnly = 'Message, steer and diff apply to workers you started yourself; a worker that one of your workers started is reached through that worker.';
  const messagingOff = run.allowMessaging ? [] : [`Task messaging is off for this task: you cannot list, message or wait on peer tasks; a human can turn it on in the task menu. Messages with your own workers, and replies to peer requests accepted earlier, still work.`];
  const lines = run.allowWorkers ? [
    ...(allowNativeSubagents ? [
      `Use native subagents for work that needs no separate worktree: research, code reading and focused analysis.`,
      `For example, a subagent reads the parser and summarizes how it handles errors.`,
    ] : []),
    `Use Squawk workers for work that needs its own worktree, its own commits or a lifecycle Squawk tracks.`,
    `Also use a Squawk worker when the task needs a model available only through another runner, even if the work is research or analysis.`,
    ...(allowNativeSubagents ? [`Native subagents need no Squawk worker, worktree, collection or destruction.`] : []),
    subagentMessaging,
    `Owned workers are available through the bundled command ${invocation}.`,
    `Commands return JSON.`,
    `By default, omit --runner, --model and --effort so the worker inherits your active runner, account, model and effort.`,
    `Only when a task requires a different runner, model or effort, use ${bundledWorkerInvocation('discover')} runners, then ${bundledWorkerInvocation('discover')} models --runner=<name> before choosing one.`,
    `Discovery lists host default-account runner status, enablement, model IDs and advertised per-model effortLevels; absent effort metadata means unknown. It uses your controller automatically.`,
    `When overrides are allowed and effortLevels is nonempty, choose an explicit --effort level for the task from that list. Do not leave effort on auto by habit.`,
    `A spawn --effort pin applies to every agent step whose effort is unset. Use a shared effort only when every affected step's model advertises that level; otherwise use a workflow with compatible per-step effort settings. A high-only model and a low-only model need separate step settings.`,
    `An empty effortLevels list advertises no levels; absent metadata means support is unknown. Do not guess supported levels or override locked native settings.`,
    `A fresh nonempty default-account catalog rejects unknown explicit default-account model pins before creating a worker and reports available models and alternative runners; unavailable, empty or stale discovery does not invent choices. Inherited defaults and accepted retries stay unchanged.`,
    ...messagingOff,
    conversationGuidance,
    `Supervised task questions arrive as inbox notices naming the task ID and ask sequence; answer with ${invocation} answer <worker-id> --ask <askSeq> '<answer>', one '<header>: <answer>' line per question (an option's label, or your own words for a question without options), which the task reads verbatim as its answer. Legacy routed questions still accept ${messaging} reply. If you cannot decide, ask the human with your own question, then answer with their decision. Progress and follow-ups never answer it, and you cannot finish while it is unanswered.`,
    `Use ${invocation} spawn --baseline parent-head --request-id <UUID> '<task>' (or an explicit committed ref).`,
    `Reuse the request ID only for the exact same task/baseline/context/runner/model/effort/workflow/skill on a retry.`,
    `Optional spawn flags: --workflow <name> or --skill <name> (mutually exclusive), --context '<selected text>' or --context-file <local-UTF-8-file> (mutually exclusive), --workspace shared (the worker runs in your worktree at your HEAD, with no worktree or branch of its own and no --baseline; see spawn --help), --attach <path> (repeatable; copies a git-ignored file from your worktree into the worker's worktree at the same relative path before it starts; tracked or unignored files and .gitignore are refused, commit those instead), --runner <runner>, --model <model>, --effort <low|medium|high|xhigh|max|auto>.`,
    `--workflow runs a catalog workflow (the built-in quick-task or a .ai/cezar/workflows/*.yaml name) inside the worker, agent and check steps alike; --skill runs one discovered skill as the worker task; omitting both means quick-task; a worker inherits your extra system prompt, never your selected skill.`,
    `--runner, --model and --effort fill only the steps that leave those fields unset; an unknown name fails. Agent steps may mix runners: each step is pinned to its own runner, account, model, effort and grants at spawn, and a step's agentProfile names its account explicitly.`,
    `Example: spawn --baseline parent-head --request-id <UUID> --runner <runner> --effort <level> --context 'Inspect only the parser' 'Review parser'. Pass --effort only with a level the selected model advertises when overrides are allowed.`,
    `Example: spawn --baseline parent-head --request-id <UUID> --workflow review 'Review the parser change'.`,
    `Task plus context text is limited to 100,000 characters.`,
    `The API also accepts up to 32 baseline-file, parent-attachment or parent-file references, with at most 8 MiB of copied attachments.`,
    `Inspect reports worker-local input paths.`,
    `Omitted --runner inherits the active parent's runner; same-runner workers inherit omitted model/account/effort, while mixed-runner workers use that runner's project/default account and model.`,
    `Omitting --effort or using --effort auto applies the same rules: same-runner workers inherit the parent's effort; workers on another runner leave effort to that runner. Omission and auto do not clear an inherited effort pin.`,
    `Accepted runner, account and grants remain fixed; model and effort may be overridden on the same runner with worker resume.`,
    `Use list to find every worker you own, including incomplete cleanup with remaining resources. Use inspect <worker-id>, collect <worker-id>, steer <worker-id> '<text>', answer <worker-id> --ask <askSeq> '<answer>', stop <worker-id>, destroy <worker-id>, diff <worker-id>, or wait <worker-id>... --mode <one|any|all> --timeout-seconds <1-7200>.`,
    `Destroy also accepts a running worker: it requests stop, waits up to 30 seconds for termination, stops the worker scope, then removes the worktree and branch. Without termination proof, cleanup stays incomplete and retains the workspace. On a scoped host, a detached descendant can survive.`,
    `Mode defaults to any; one requires one worker, all requires every selected worker to settle.`,
    `cancel-wait <wait-id> stops one wait, is safe to retry, and never touches workers.`,
    `CLI wait registers and returns immediately: end your turn to release capacity, then Squawk resumes you on a selected terminal outcome or deadline (default 600 seconds).`,
    `Your other waits stay open beside it; timeout/cancellation reports partial outcomes and unresolved workers. You can also call task_wait (or hsq task wait), which holds up to 25 seconds and returns inline on a match (done: true — keep working) or parks with parked: true (end your turn so Squawk can wake you).`,
    `When a worker you wait on parks before finishing, Squawk sends you a notice from it naming what it waits on, at most one per wait; like any message it wakes you and closes no wait. When a worker you wait on enters a usage-limit or provider-error hold, Squawk sends a notice with its hold details and resume command.`,
    `collect returns revision/status/settled plus typed summary/head/diff/artifacts availability and records the latest evidence under the parent. A truncated summary names summary.fullCommand, which reads the full final message by line ranges.`,
    `An available diff.path points to a JSON result file: read its diffSnapshot field for the bounded patch, not the file as a raw patch.`,
    `Running output is partial.`,
    `Collect the latest settled revision of every worker before completing; Continue invalidates older readiness.`,
    `A done while workers are live or uncollected is refused once with what to do first; done again while workers are live makes Squawk wait on them for you and wake you when they have all settled, never silently finishing.`,
    `If a parent is already under review, Continue the parent first, then the worker.`,
    `Review changes and deliberately integrate desired worker commits with Git before cleanup; no automatic merge or review acceptance.`,
    `Collect/integrate desired results, destroy owned resources, explicitly delete child histories through the cockpit/API, then delete parent history.`,
    `Summary and bounded diff snapshots survive until parent deletion; general artifact bytes are not archived.`,
    `Branch/path strings and SHAs are historical descriptors after removal.`,
    `At most 32 outstanding workers (accepted, live, or not yet verifiably destroyed) and 1,024 creations per parent; destroy finished workers to free capacity; a worker that fails before its first step frees its own slot. These limits bound resources and runaway spawning, not spending; 32 undelivered steering messages per worker.`,
    `Review is a human gate.`,
    `Destruction may be incomplete; inspect remaining resources and retry explicitly.`,
    `Credentials are supplied only in the environment: never read, echo, forward or include them in commands, messages, prompts, events or files.`,
    `A worker may start one shared-workspace worker of its own at a time. ${ownWorkersOnly} Workers cannot message peers.`,
    `This is cooperative local supervision, not process isolation.`,
  ] : [
    ...(allowNativeSubagents ? [`Use native subagents for research, code reading and focused analysis.`] : []),
    subagentMessaging,
    WORKERS_OFF,
    ...(run.hasReceipts ? [`You still manage the workers you own with ${invocation} list, inspect, collect, steer, answer, stop, destroy, diff and wait. ${ownWorkersOnly} Collect the latest settled revision of every worker before completing.`] : []),
    ...messagingOff,
    conversationGuidance,
  ];
  return lines.join(' ');
}

/** Render worker or root delegation instructions from the run snapshot and credential state. */
export function delegationInstructions(run: LaunchRunSnapshot, runner: string | undefined, hasToken: boolean): string {
  const invocation = bundledWorkerInvocation();
  const messaging = bundledWorkerInvocation('message');
  const allowNativeSubagents = nativeSubagentsEnabled(runner ?? run.runner);
  // hearsay-tools/cezarion#2279: native subagents are allowed where the runner supports them; tasks talk only through hsq message.
  const { only: subagentOnly, channel: subagentMessaging } = nativeSubagentCopy(allowNativeSubagents, messaging);
  if (!hasToken) {
    return `Squawk workers and task messaging are off for this task; a human can turn them on in the task menu, and they reach you at your next session. ${subagentOnly}`;
  }
  const conversationGuidance = conversationGuidanceText(invocation, messaging);
  return run.delegationRole === 'worker'
    ? workerSessionInstructions(run, invocation, conversationGuidance, allowNativeSubagents, subagentMessaging)
    : rootSessionInstructions(run, invocation, messaging, conversationGuidance, allowNativeSubagents, subagentMessaging);
}

/**
 * Delegation prompt launch part (`order: 5`, after `core:session-credential` at `1` and before
 * ADR 0072 feature parts at `10/20/30/40`, keeping the shipped system prompt byte-for-byte).
 */
export const delegationInstructionsLaunchPart: LaunchPartDefinition = {
  id: 'delegation:instructions',
  order: 5,
  contribute(context) {
    const run = context.run;
    if (!run || run.delegationRole === 'invalid') return undefined;
    const url = productEnv('DELEGATION_URL', context.env);
    if (!url) return undefined;
    const hasToken = Boolean(productEnv('DELEGATION_TOKEN', context.env));
    return { prompt: delegationInstructions(run, context.runner ?? run.runner, hasToken) };
  },
};

/**
 * Interim task-spawn gate registered by `delegation/` during S1–S4 (moved into `features/workers/`
 * in S5). Applies the same `allowWorkers` family switch that `hsq worker spawn` checks today.
 */
export const delegationTaskSpawnGate: TaskSpawnGateDefinition = {
  id: 'workers:spawn',
  authorize: ({ family }) => (workersAllowed(family)
    ? undefined
    : { code: 'incompatible_state', message: WORKERS_OFF }),
  workspaces: {
    port: workerWorkspacePort,
    plan: (kind, request) => workspaceKinds[kind].plan(request),
    prepareContext: (kind, options) => workspaceKinds[kind].prepareContext(options),
    formatContextTask: workerContextTask,
  },
};

export function registerDelegationTaskSpawnGate(): void {
  registerTaskSpawnGate(delegationTaskSpawnGate);
  registerAgentTool(sessionTaskStartAgentTool);
}

/** Owns or shares one invisible loopback listener in this controller, for cockpit AND headless use. */
export class DelegationController {
  readonly service: DelegationService;
  readonly credentials: CredentialRegistry;
  private readonly sessionController?: CoreSessionController | undefined;
  private transport?: SessionTransport | undefined;
  private mountedDelegation?: { url: string; unmount(): void } | undefined;
  private projects = new Map<string, { project: DelegationProject; detach(): void }>();
  private closed = false;
  private warned = false;
  /** `cleanup` lets the service destroy workers; when `sessionController` is supplied it owns transport, credentials and TaskCleanup. */
  constructor(cleanup?: WorkerCleanupFactory, sessionController?: CoreSessionController) {
    this.sessionController = sessionController;
    this.credentials = sessionController?.credentials ?? new CredentialRegistry();
    const serviceCleanup: WorkerCleanupFactory | undefined = sessionController && cleanup
      ? (project, isAttached, serialize) => {
          const port = sessionController.cleanupFor(project.id);
          return port
            ? {
                request: (workerId, check, options) => port.request(workerId, check, options),
                armAfterRecovery: () => {},
                detach: () => {},
              }
            : cleanup(project, isAttached, serialize);
        }
      : cleanup;
    this.service = new DelegationService(serviceCleanup);
  }
  get url(): string | undefined {
    return this.mountedDelegation?.url
      ?? this.sessionController?.urlFor(DELEGATION_ROUTE_PREFIX)
      ?? this.transport?.urlFor(DELEGATION_ROUTE_PREFIX);
  }
  static async start(cleanup?: WorkerCleanupFactory, sessionController?: CoreSessionController): Promise<DelegationController> {
    const controller = new DelegationController(cleanup, sessionController);
    // Always on since hearsay-tools/cezarion#2784: each task's switches gate workers and messaging.
    if (sessionController) {
      sessionController.setSessionUrlPrefix(DELEGATION_ROUTE_PREFIX);
      controller.ensureMounted();
      return controller;
    }
    try {
      controller.transport = await startSessionTransport();
      controller.ensureMounted();
    } catch { controller.unavailable(); }
    return controller;
  }
  private ensureMounted(): string | undefined {
    if (this.closed) return undefined;
    const routes = () => createDelegationRoutes(this.service, this.credentials);
    if (this.sessionController) {
      this.mountedDelegation ??= this.sessionController.mount(DELEGATION_ROUTE_PREFIX, routes());
      return this.mountedDelegation?.url;
    }
    if (!this.transport) return undefined;
    this.mountedDelegation ??= this.transport.mount(DELEGATION_ROUTE_PREFIX, routes());
    return this.mountedDelegation.url;
  }
  private unavailable() {
    if (!this.warned) { this.warned = true; console.warn('Delegation unavailable; ordinary runs remain enabled.'); }
  }
  attachProject(project: DelegationProject & { manager: Pick<RunManager, 'setLaunchSession' | 'setFamilyReconcileParticipant'> }): () => void {
    if (this.closed) return () => {};
    this.projects.get(project.id)?.detach();
    const detachConversationReconciler = attachConversationReconciler(project);
    let unregister: (() => void) | undefined;
    let clear: () => void;
    try {
      unregister = this.service.registerProject(project);
      const url = this.ensureMounted();
      // When sharing `CoreSessionController`, it owns `setLaunchSession` and project credential revocation.
      clear = url && !this.sessionController
        ? attachLaunchSession(project, url, this.credentials)
        : () => {};
    } catch (error) {
      unregister?.();
      detachConversationReconciler();
      throw error;
    }
    const detach = () => {
      detachConversationReconciler();
      clear(); unregister();
      // By project, not by run: a credential outlives nothing the store has to list (#779).
      if (!this.sessionController) this.credentials.revokeProject(project.id);
      if (this.projects.get(project.id)?.detach === detach) this.projects.delete(project.id);
    };
    this.projects.set(project.id, { project, detach });
    return detach;
  }
  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    for (const { detach } of [...this.projects.values()]) detach();
    if (!this.sessionController) this.credentials.close();
    this.mountedDelegation?.unmount();
    this.mountedDelegation = undefined;
    const transport = this.transport; this.transport = undefined;
    await transport?.close();
  }
}
