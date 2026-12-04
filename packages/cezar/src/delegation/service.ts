import { spawnCapacityRefusal } from './capacity.ts';
import { commandText } from '../home/command.ts';
import { WAIT_KINDS } from '../workflows/run/wait-kinds.ts';
import { isUntouchedCancelledRun } from '../workflows/run/run-guards.ts';
import { projectPaths } from '../project-paths.ts';
import type { Home } from '../home/home.ts';
import { assertReplyDirection, sendRequestContext, sendAdmission, sendMessage, sendInput, type ConversationPair } from './conversation-send.ts';
import { discoverTasks } from './task-discovery.ts';
import { discoveredRunners, missingModelChoices, type HostDiscovery } from '../discovery/choices.ts';
import { assertConversationCapacity, commitAccepted, inboxEntryIn, inboxSlotsUsed,
  orphanedPeerMessage, resolvePair, takesPart, projectConversationEvents, reconcileConversationState, withReplyOutcome, type InboxEntry } from './conversations.ts';
export { rootDelegation } from './conversations.ts';
import { conversationCapacity } from './questions.ts';
import { collectWorkerEvidence, finalWorkerMessage, revalidateRetainedWorkerResult } from './results.ts';
import { workerRevision } from '../workflows/run/supervisor-readiness.ts';
import { summaryPage } from './worker-summary.ts';
import { workerContextTask } from './context.ts';
import { workerExecutionsOf } from './worker-executions.ts';
import { acceptedWorkerIdentitySchema, boundWorkerAccountEnv, continuationDefStep, workerContextHash, workerIdentity, workerStepIdentity, workerWorkflowHash } from '../core/execution-identity.ts';
import { latestSessionStep, workerContinuationStep } from '@open-mercato/cezar-contract/run-predicates';
import { isUsageLimitHold, usageLimitHoldOf } from '@open-mercato/cezar-contract/usage-limit-hold';
import { AGENT_MODELS_LOCKED_ERROR, agentModelsLocked } from '../core/agent-model-policy.ts';
import { buildChildEnv } from '../core/agent-env.ts';
import { readAgentModelSettings } from '../agent-config/models.ts';
import { formatModelIdentity, normalizeModelForBackend } from '../core/model-identity.ts';
import { modelConflictsWithRunner } from '../core/model-presets.ts';
import { createHash, randomUUID } from 'node:crypto';
import {
  discoveryRequestSchema,
  type DiscoveryRequest,
  type DiscoveryResponse,
} from '@open-mercato/cezar-contract/discovery';
import {
  CONVERSATION_PAGE_MESSAGES,
  conversationSendEffectSchema,
  decodeConversationCursor,
  encodeConversationCursor,
  conversationSendRequestSchema,
  conversationInspectRequestSchema,
  conversationCancelRequestSchema,
  inboxReceiptRequestSchema,
  requestWaitRequestSchema,
  type ConversationSendRequest,
  type ConversationSendResult,
  type ConversationInspectRequest,
  type ConversationInspectResult,
  type ConversationCancelRequest,
  type ConversationMessage,
  type ConversationState,
  type InboxReserveResult,
  type InboxReceiptRequest,
  type InboxReceiptResult,
  type RequestWaitRequest,
  type RequestOutcome,
} from '@open-mercato/cezar-contract/conversations';
import {
  ISOLATED_BASELINE_REFUSAL,
  WORKSPACE_CHOICES,
  sharedSpawnRefusal,
  workerSpawnRequestSchema,
  workerSteerRequestSchema,
  workerAnswerRequestSchema,
  workerWaitRequestSchema,
  peerWaitRequestSchema,
  type PeerWaitRequest,
  workerParamsSchema,
  workerSummaryRequestSchema,
  workerCancelWaitRequestSchema,
  type WorkerCancelWaitRequest,
  type WorkerListPage,
  type WorkerListQuery,
  type WorkerCollectedResult,
  type WorkerInspection,
  type WorkerOperation,
  type WorkerParams,
  type WorkerSpawnRequest,
  type WorkerSteerRequest,
  type WorkerAnswerRequest,
  type WorkerAnswerResult,
  type WorkerSummaryPage,
  type WorkerSummaryRequest,
  type WorkerDestroyResult,
  type WorkerWait,
  type WorkerWaitRequest,
  type WorkerWorkspace,
} from '@open-mercato/cezar-contract/delegation';
import type { AgentInput } from '@open-mercato/cezar-contract';
import { messagingAllowed } from '@open-mercato/cezar-contract/task-options';
import { completionWaitEntry, peerWaitView, workerCompletionWaitProjection, workerWaitEntryToLegacy, type DeadlinedTaskWaitEntry } from '@open-mercato/cezar-contract/waits';
import type { RunStore, RunRecord } from '../runs/store.ts';
import { assertConversationIdFree, ConversationIdInUseError } from '../runs/conversation-identity.ts';
import { workerDestroyView, workerOutcome, workerObservation } from '../runs/delegation-state.ts';
import { acceptedRequest } from '../runs/conversation-ledger.ts';
import { childSpawnGrant, conversationOf, DEFAULT_GRANTS, defaultSpawnKind, familyRecordOf, grantsOf, historyDeleting, inspectableReceipts, isFamilyRecord, mayOperate, receiptsOf, supervisedReceipts, supervisorIdOf } from '../runs/task-rights.ts';
import { recordedDirectory } from '../runs/shared-hosts.ts';
import type { RunManager } from '../workflows/run.ts';
import type { DelegationExecutionSettings } from '../workflows/run/types.ts';
import { QUICK_TASK_WORKFLOW, skillTaskSteps, plannedWorkflow, allowedToolsForStep, stepKind, type WorkflowDef, type WorkflowStepDef } from '../workflows/types.ts';
import { resolveRunnerSkill } from '../core/runner-skill-reference.ts';
import { findWorkflow } from '../workflows/load.ts';

import type { Caller } from '../core/session-credentials.ts';
import { isAuthenticatedCaller } from '../core/session-credentials.ts';
import { parseDelegationEffort } from '../core/effort.ts';
import { authorizeWorkerList, authorizeSpawn, authorizeSpawnReplay, authorizeWorker, authorizeSupervisorAnswer, authorizeCancelWait, authorizeRetainedResult, requireWorkersAllowed, workspaceChoiceOf } from './policy.ts';
import { uuidFrom } from '../core/uuid-from.ts';
import { DelegationPolicyError, MessagingOffError } from '../core/delegation-error.ts';
import { resolveWorkerBaseline } from '../workspaces/workspace.ts';
import { workerWorkspacePort, workspaceKindOf, workspaceKinds, type WorkspaceKind } from './workspace-kinds.ts';
import { registeredRunnerId } from '../core/runner-registry.ts';

export type DelegationManager = Pick<RunManager,
  | 'acknowledgeInbox' | 'answerPendingQuestion' | 'awaitRunTermination' | 'canClaimInboxInput'
  | 'cancelPeerWait' | 'cancelWorkerWait' | 'claimWorkerCleanup' | 'continueRun'
  | 'deliverConversationInput' | 'enqueueOwnedRun' | 'isActive' | 'pauseWorkerCleanup'
  | 'previewHost' | 'reconcileWorkerWaits' | 'recoverWorkerCleanup' | 'registerPeerWait'
  | 'runnerSkills' | 'registerRequestWait' | 'registerWorkerWait' | 'releaseInbox' | 'requestWorkerStop'
  | 'reserveInboxInputs' | 'selectDelegationExecutionSettings' | 'setWorkerWorkspaces' | 'settleOrphanedWorkerExecution'
  | 'steerWorker' | 'takeWorkerTerminationBlocker'>;

export type DelegationProject = { home: Home; id: string; root: string; store: RunStore; manager: DelegationManager };

/** An explicit destroy's choices: `discardWork` deletes uncommitted changes and unlanded commits
 *  instead of refusing to (hearsay-tools/squawk#3553). */
export type DestroyOptions = { discardWork?: boolean | undefined };

/** One registered project's destroy state and retry lifecycle, as `WorkerCleanup` (`worker-cleanup.ts`) implements it. */
export type WorkerCleanupPort = {
  request(workerId: string, check: () => RunRecord, options?: DestroyOptions): Promise<WorkerDestroyResult>;
  armAfterRecovery(): void;
  detach(): void;
};
/** Builds a project's cleanup when it registers. The process entries supply `workerCleanups()`, as they
 *  supply discovery; a service built without one refuses destroys, so it never loads the removal path. */
export type WorkerCleanupFactory = (project: DelegationProject, isAttached: () => boolean,
  serialized: <T>(key: string, operation: () => Promise<T>) => Promise<T>) => WorkerCleanupPort;

/**
 * Resolve an explicit workflow or skill. With neither, use the built-in quick-task constant, not
 * a repo override. Require at least one agent step and resolve its runner/account independently.
 */
async function resolveSpawnWorkflow(project: Pick<DelegationProject, 'root' | 'manager' | 'home'>, request: WorkerSpawnRequest): Promise<WorkflowDef> {
  const root = project.root;
  if (request.skill !== undefined) {
    return plannedWorkflow(skillTaskSteps(request.skill));
  }
  if (request.workflow === undefined) return QUICK_TASK_WORKFLOW;
  const workflow = await findWorkflow(root, request.workflow);
  if (!workflow) throw new DelegationPolicyError('invalid_input', `Unknown workflow "${request.workflow}"; the catalog holds the built-in quick-task and .ai/cezar/workflows/*.yaml`);
  if (!workflow.steps.some(step => stepKind(step) === 'agent')) throw new DelegationPolicyError('invalid_input', `Workflow "${request.workflow}" has no agent step for a worker to run`);
  return workflow;
}

type WorkerGrants = { allowedTools?: string[]; bashAllowlist?: string[] };
/**
 * Intersect authored step grants with parent grants. Unset step grants inherit; unset parent
 * tools use the runner default and unset Bash rules mean unrestricted Bash. Native enforcement
 * remains runner-specific.
 */
function narrowGrants(parent: { allowedTools?: readonly string[]; bashAllowlist?: readonly string[] }, step: WorkflowStepDef, runner: string): WorkerGrants {
  const parentTools = step.allowedTools === undefined ? parent.allowedTools : parent.allowedTools ?? allowedToolsForStep(undefined, runner);
  const allowedTools = step.allowedTools === undefined ? parent.allowedTools : step.allowedTools.filter(tool => parentTools!.includes(tool));
  const bashAllowlist = step.bashAllowlist === undefined ? parent.bashAllowlist
    : parent.bashAllowlist === undefined ? [...step.bashAllowlist] : step.bashAllowlist.filter(command => parent.bashAllowlist!.includes(command));
  return { ...(allowedTools === undefined ? {} : { allowedTools: [...allowedTools] }), ...(bashAllowlist === undefined ? {} : { bashAllowlist: [...bashAllowlist] }) };
}

/** One resolved agent step: what the identity pins and what the public definition carries. */
type ResolvedSpawnStep = { step: WorkflowStepDef; settings: DelegationExecutionSettings; grants: WorkerGrants };

/**
 * Resolve each agent step before acceptance. Step choices override spawn defaults; equal
 * selections share resolution. Bind account, runner, model, effort and narrowed grants together.
 */
async function resolveSpawnSteps(manager: DelegationManager, parentId: string, request: WorkerSpawnRequest, workflow: WorkflowDef, validateModel: (step: WorkflowStepDef, settings: DelegationExecutionSettings) => Promise<void>): Promise<ResolvedSpawnStep[]> {
  const cache = new Map<string, Promise<DelegationExecutionSettings>>();
  const resolved: ResolvedSpawnStep[] = [];
  for (const step of workflow.steps) {
    if (stepKind(step) !== 'agent') continue;
    const selection = {
      ...(step.runner ?? request.backend) === undefined ? {} : { backend: registeredRunnerId((step.runner ?? request.backend)!) },
      ...(step.model ?? request.model) === undefined ? {} : { model: step.model ?? request.model },
      ...(step.effort ?? request.effort) === undefined ? {} : { effort: step.effort ?? request.effort },
      ...(step.agentProfile === undefined ? {} : { agentProfile: step.agentProfile }),
    };
    const key = JSON.stringify(selection);
    let pending = cache.get(key);
    if (!pending) { pending = manager.selectDelegationExecutionSettings(parentId, selection, settings => validateModel(step, settings), readAgentModelSettings); cache.set(key, pending); }
    const settings = await pending;
    resolved.push({ step, settings, grants: narrowGrants({ ...(settings.allowedTools === undefined ? {} : { allowedTools: settings.allowedTools }),
      ...(settings.bashAllowlist === undefined ? {} : { bashAllowlist: settings.bashAllowlist }) }, step, settings.runner) });
  }
  return resolved;
}

function stepIdentityFields({ settings, grants }: ResolvedSpawnStep) {
  return { account: settings.accountBinding, grants, ...(settings.model === undefined ? {} : { model: settings.model }), ...(settings.effort === undefined ? {} : { effort: settings.effort }) };
}

/** `choice` is the workspace the request resolved to: named, or the first kind of the caller's grant. */
function spawnRequestHash(request: WorkerSpawnRequest, choice: keyof typeof WORKSPACE_CHOICES): string {
  const effortPin = parseDelegationEffort(request.effort);
  // A shared worker runs at its host's HEAD with or without `--baseline parent-head`: one request either way.
  return createHash('sha256').update(JSON.stringify({ task: request.task, baseline: choice === 'shared' ? undefined : request.baseline,
    ...(request.context === undefined ? {} : { context: request.context }),
    ...(request.backend === undefined ? {} : { backend: request.backend }),
    ...(request.model === undefined ? {} : { model: request.model }),
    ...(effortPin === undefined ? {} : { effort: effortPin }),
    ...(request.workflow === undefined ? {} : { workflow: request.workflow }),
    ...(request.skill === undefined ? {} : { skill: request.skill }),
    ...(choice === 'isolated' ? {} : { workspace: choice }),
  })).digest('hex');
}

function replayedSpawn(project: DelegationProject, family: RunRecord, parent: RunRecord, requestId: string, requestHash: string) {
  // A request ID is the caller's own: another supervisor's same ID is another worker.
  const receipt = supervisedReceipts(family, parent.id).find(r => r.requestId === requestId);
  if (!receipt) return;
  if (receipt.requestHash !== requestHash) throw new DelegationPolicyError('invalid_input', 'Request ID payload conflict');
  const worker = project.store.getRun(receipt.workerId);
  if (worker?.delegation?.role !== 'worker' || supervisorIdOf(worker) !== parent.id || !mayOperate(parent, worker, 'spawn')) throw new DelegationPolicyError('denied_scope', 'Worker scope denied');
  return { workerId: worker.id, baselineSha: worker.delegation.workspace.baselineSha };
}

/** The public definition carries what each agent step RESOLVED to — runner, account,
 *  model, effort and the narrowed grants — so the bound `workflowDef` and the private
 *  per-step identity describe the same launch and the manager can hold them against each
 *  other. Check steps run as authored. */
function boundSpawnWorkflow(catalog: WorkflowDef, resolvedSteps: ResolvedSpawnStep[]): WorkflowDef {
  return { ...catalog, steps: catalog.steps.map(step => {
    const entry = resolvedSteps.find(candidate => candidate.step === step);
    if (!entry) return step;
    const { model: _model, effort: _effort, allowedTools: _tools, bashAllowlist: _bash, ...authored } = step;
    return { ...authored, runner: entry.settings.runner, agentProfile: entry.settings.accountBinding!.profileId,
      ...(entry.settings.model === undefined ? {} : { model: entry.settings.model }),
      ...(entry.settings.effort === undefined ? {} : { effort: entry.settings.effort }),
      ...entry.grants };
  }) };
}

type PreparedSpawnContext = Awaited<ReturnType<WorkspaceKind['prepareContext']>>;
type AcceptedSpawnIdentity = ReturnType<typeof acceptedWorkerIdentitySchema.parse>;

async function acceptSpawnedWorker(args: {
  project: DelegationProject; parent: RunRecord; family: RunRecord; request: WorkerSpawnRequest; catalog: WorkflowDef;
  resolvedSteps: ResolvedSpawnStep[]; settings: DelegationExecutionSettings; identity: AcceptedSpawnIdentity;
  workspace: WorkerWorkspace; baselineSha: string; requestHash: string; prepared: PreparedSpawnContext | undefined;
  current: () => DelegationProject; caller: Caller;
}): Promise<{ workerId: string; baselineSha: string }> {
  const { project, parent, family, request, catalog, resolvedSteps, settings, identity, workspace, baselineSha, requestHash, prepared, caller } = args;
  const context = prepared?.recipe;
  let accepted = false;
  try {
    // Ref resolution yields to Finish, revocation and project disposal; recheck before acceptance.
    if (args.current() !== project) throw new DelegationPolicyError('denied_scope', 'Worker scope denied');
    authorizeSpawn(caller, project.store.getRun(parent.id), project.id, id => project.store.getRun(id), workspace.kind);
    const spawnGrant = childSpawnGrant(parent);
    const workflowDef = boundSpawnWorkflow(catalog, resolvedSteps);
    const worker = project.store.createOwnedRun({
      title: request.task.slice(0, 200), task: context ? workerContextTask(request.task, context) : request.task, workflow: workflowDef.name,
      runner: settings.runner, model: settings.model, effort: settings.effort, agentProfile: identity.account.profileId,
      systemPrompt: settings.systemPrompt, workflowDef,
      autonomous: parent.autonomous,
      steps: workflowDef.steps.map(step => ({ id: step.id, name: step.name ?? step.id, kind: stepKind(step), ...(step.kind === 'plugin' ? { pluginKind: step.pluginKind } : {}) })),
    }, family.id, request.requestId, { role: 'worker', permissions: [...DEFAULT_GRANTS.worker.operate], ...(spawnGrant ? { spawnGrant } : {}),
      parentRunId: family.id, ...(parent.id === family.id ? {} : { supervisorRunId: parent.id }), workspace, ...(context ? { context } : {}) }, requestHash, spawnCapacityRefusal, {
      ...identity, ...(context ? { contextHash: workerContextHash(context) } : {}),
      // A named catalog chain or skill is bound like the context recipe; the default quick-task leaves the identity as before.
      ...(request.workflow === undefined && request.skill === undefined ? {} : { workflowHash: workerWorkflowHash(workflowDef) }),
    });
    accepted = true;
    project.manager.enqueueOwnedRun(worker.id);
    return { workerId: worker.id, baselineSha };
  } finally { if (!accepted) await prepared?.discard(); }
}

/** Messaging off refuses new peer sends (hearsay-tools/cezarion#2784). Called after an exact retry of
 *  an accepted message has returned; a reply to a request accepted earlier still passes. */
function assertNewPeerSend(pair: ConversationPair, request: ConversationSendRequest): void {
  if (pair.relationship === 'peer' && request.kind !== 'reply' && !messagingAllowed(pair.sender)) throw new MessagingOffError();
}

/** A single controller's shared policy adapter; managers retain scheduling and lifecycle ownership. */
export class DelegationService {
  private discovery?: HostDiscovery;
  setDiscovery(discovery: HostDiscovery): void { this.discovery = discovery; }
  async discover(caller: Caller, value: DiscoveryRequest): Promise<DiscoveryResponse> {
    const project = this.context(caller);
    const request = discoveryRequestSchema.parse(value);
    if (request.kind === 'tasks') return discoverTasks(project.store, caller.runId, request);
    // Discovery accompanies spawn authority, including roots persisted before this command existed.
    const callerRun = project.store.getRun(caller.runId);
    authorizeSpawnReplay(caller, callerRun, project.id);
    const family = familyRecordOf(callerRun, id => project.store.getRun(id));
    if (!family) throw new DelegationPolicyError('denied_scope', 'Worker scope denied');
    requireWorkersAllowed(family);
    if (!this.discovery) throw new DelegationPolicyError('unavailable_transport', 'Host discovery is unavailable');
    return request.kind === 'models' ? this.discovery.models.get(registeredRunnerId(request.runner)) : discoveredRunners(await this.discovery.providers());
  }
  private async assertCatalogModel(runner: string, model: string, backendModel: string | undefined, modelIdentity: string | undefined): Promise<void> {
    if (!this.discovery) return;
    const choices = await missingModelChoices(this.discovery, runner, model, backendModel, modelIdentity);
    if (!choices) return;
    const alternatives = choices.otherRunners.join(', ') || 'none';
    const available = choices.availableModels.map(row => `${row.id}${row.effortLevels ? ` (effort: ${row.effortLevels.join(', ') || 'none advertised'})` : ''}`).join('; ');
    // Full choices remain structured even when the human-readable error reaches its bound.
    throw new DelegationPolicyError('invalid_input', `Model "${model}" is not in the ${runner} catalog. Available models: ${available.slice(0, 1200)}. Other runners listing "${model}": ${alternatives}. ${commandText(`Use cez discover models --runner=${runner}.`)}`, choices);
  }
  private async validateModels(request: WorkerSpawnRequest, resolved: Pick<ResolvedSpawnStep, 'step' | 'settings'>[]): Promise<void> {
    if (!this.discovery) return;
    const checked = new Set<string>();
    for (const { step, settings } of resolved) {
      // The host catalog says nothing authoritative about a different named account.
      if (settings.accountBinding?.profileId !== 'default') continue;
      const model = (step.model ?? request.model)?.trim();
      if (!model) continue; // Inherited/default models keep their existing resolution path.
      const runner = settings.runner;
      const key = JSON.stringify([runner, model]);
      if (checked.has(key)) continue;
      checked.add(key);
      await this.assertCatalogModel(runner, model, settings.model, settings.modelIdentity);
    }
  }
  private projects = new Map<string, DelegationProject>();
  private serial = new Map<string, Promise<unknown>>();
  private cleanups = new Map<string, WorkerCleanupPort>();
  private lifecycleSubscriptions = new Map<string, () => void>();
  constructor(private readonly cleanup?: WorkerCleanupFactory) {}
  registerProject(project: DelegationProject): () => void {
    const existing = this.projects.get(project.id);
    if (existing?.store === project.store && existing.manager === project.manager) return () => {};
    this.cleanups.get(project.id)?.detach();
    this.lifecycleSubscriptions.get(project.id)?.();
    existing?.manager.pauseWorkerCleanup();
    this.projects.set(project.id, project);
    // Close any legacy pre-E5 `worker-question-routed` RequestOutcome when the asking task's
    // pending ask is answered directly by an operator or closed unanswered.
    const unsubscribe = project.store.lifecycle.subscribe({
      'run.event': ({ runId, event }) => {
        if (event.type === 'human-input-delivered' && event.source !== 'parent' && typeof event.askSeq === 'number') {
          this.closeLegacyRoutedQuestionOutcome(project.store, runId, event.askSeq, 'completed-without-reply');
        } else if (event.type === 'human-ask-closed' && typeof event.askSeq === 'number') {
          this.closeLegacyRoutedQuestionOutcome(project.store, runId, event.askSeq, event.reason === 'parent-stopped' ? 'parent-stopped' : 'completed-without-reply');
        }
      },
    });
    this.lifecycleSubscriptions.set(project.id, unsubscribe);
    // The port stays for the manager's life: a manager whose project detached still settles the worker runs it holds.
    project.manager.setWorkerWorkspaces(workerWorkspacePort);
    if (this.cleanup) this.cleanups.set(project.id, this.cleanup(project, () => this.projects.get(project.id) === project,
      (key, operation) => this.serialized(key, operation)));
    return () => {
      if (this.projects.get(project.id) === project) {
        this.cleanups.get(project.id)?.detach();
        this.lifecycleSubscriptions.get(project.id)?.();
        this.lifecycleSubscriptions.delete(project.id);
        project.manager.pauseWorkerCleanup();
        this.projects.delete(project.id);
        this.cleanups.delete(project.id);
      }
    };
  }
  private closeLegacyRoutedQuestionOutcome(store: RunStore, runId: string, askSeq: number, reason: 'parent-stopped' | 'completed-without-reply'): void {
    const run = store.getRun(runId);
    if (run?.delegation?.role !== 'worker') return;
    const rootId = run.delegation.parentRunId;
    const root = store.getRun(rootId);
    if (root?.delegation?.role !== 'root' || historyDeleting(root)) return;
    const state = root.delegation.conversation;
    if (!state) return;
    const requestId = uuidFrom(`worker-question:${runId}:${askSeq}`);
    if (!state.messages.some(message => message.id === requestId && !!message.question)) return;
    if (state.outcomes.some(outcome => outcome.requestId === requestId)) return;
    const status: RequestOutcome['status'] = reason === 'parent-stopped'
      ? (root.status === 'failed' ? 'failed' : root.status === 'cancelled' || root.stopping ? 'cancelled' : 'completed-without-reply')
      : 'completed-without-reply';
    try {
      store.commitConversation(rootId, {
        ...state,
        outcomes: [...state.outcomes, { requestId, status, observedAt: new Date().toISOString() }],
      });
      const updated = store.getRun(rootId);
      if (updated) projectConversationEvents(store, updated);
    } catch (error) {
      console.warn(`[hsq] legacy routed question outcome not closed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  /** Called only after manager recovery, when persisted destroy intents may be retried. */
  armDestroyRetries(projectId: string): void { this.cleanups.get(projectId)?.armAfterRecovery(); }
  /** The data directory of the caller's project, for the listener's migration admission. */
  projectDataDir(caller: Caller): string | undefined {
    const project = isAuthenticatedCaller(caller) ? this.projects.get(caller.projectId) : undefined;
    return project ? projectPaths(project.root).write : undefined;
  }
  private cleanupFor(project: DelegationProject): WorkerCleanupPort {
    const cleanup = this.cleanups.get(project.id);
    if (!cleanup) throw new DelegationPolicyError('unavailable_transport', 'Worker cleanup is unavailable');
    return cleanup;
  }
  private context(caller: Caller) {
    const project = isAuthenticatedCaller(caller) ? this.projects.get(caller.projectId) : undefined;
    if (!project) throw new DelegationPolicyError('denied_scope', 'Worker scope denied');
    return project;
  }
  private async serialized<T>(key: string, operation: () => Promise<T>): Promise<T> {
    const previous = this.serial.get(key) ?? Promise.resolve();
    const next = previous.catch(() => {}).then(operation);
    this.serial.set(key, next);
    try { return await next; } finally { if (this.serial.get(key) === next) this.serial.delete(key); }
  }
  private target(caller: Caller, params: WorkerParams, operation: WorkerOperation) {
    const project = this.context(caller);
    const { workerId } = workerParamsSchema.parse(params);
    const parent = project.store.getRun(caller.runId);
    const worker = project.store.getRun(workerId);
    authorizeWorker(caller, worker, operation, parent, project.id);
    return { project, parent: parent!, worker: worker! };
  }
  /** The resolved pair (`resolvePair`). A peer's own durable records (history, its requests, its
   *  inbox) are read through `peerRecords` instead, which a deleted peer does not block. */
  private conversationPair(caller: Caller, recipientRunId: string, send = false): ConversationPair {
    const project = this.context(caller);
    return { project, ...resolvePair(project.store.getRun(caller.runId), project.store.getRun(recipientRunId), id => project.store.getRun(id), send) };
  }
  /** The caller's own peer records need only its participation: a task that may message peers and
   *  whose own history is not being deleted. The record read names the counterpart; a deleted peer does not block it. */
  private peerRecords(caller: Caller) {
    const project = this.context(caller);
    const self = project.store.getRun(caller.runId);
    if (!self || !grantsOf(self).message.includes('peer') || historyDeleting(self)) throw new DelegationPolicyError('denied_scope', 'Worker scope denied');
    return { project, self };
  }
  /** The ledger a new message lands in (spec § 2, Which ledger holds a message): a new request or
   *  progress message in the sender's family ledger, a follow-up or reply with the request it names. */
  private ledgerFor(pair: ConversationPair, request: ConversationSendRequest): RunRecord {
    if (pair.relationship === 'family') return pair.root;
    const ledger = request.kind === 'reply' ? pair.recipient : pair.sender;
    // A peer that never opened a session has no ledger, so it holds no request to reply to.
    if (!isFamilyRecord(ledger)) throw new DelegationPolicyError('denied_scope', 'Worker scope denied');
    return ledger;
  }
  private currentConversation(project: DelegationProject, root: RunRecord): ConversationState {
    // A ledger whose history is being deleted is read as it stands: reconciliation would write to it.
    if (historyDeleting(root)) return conversationOf(root) ?? { messages: [], outcomes: [] };
    const state = reconcileConversationState(root, (id) => project.store.getRun(id), new Date().toISOString(), run => run.delegation?.role === 'worker'
      ? project.store.workerExecutions.readWorkerExecution(run.id)?.phase === 'complete' : !project.manager.isActive(run.id), id => project.store.isUnreadable(id));
    // The commit moves settled history to the archive; a ledger with nothing to reconcile compacts on
    // its own, so only active load counts toward capacity (hearsay-tools/squawk#4192).
    if (state && state !== conversationOf(root)) project.store.commitConversation(root.id, state);
    else if (state) project.store.compactConversation(root.id);
    return conversationOf(project.store.getRun(root.id)) ?? state ?? { messages: [], outcomes: [] };
  }
  private conversationReceipt(project: DelegationProject, ledgerId: string, message: ConversationSendResult['message']): ConversationSendResult {
    const recipient = project.store.getRun(message.recipientRunId);
    const input = recipient?.agentInputs?.find(input => input.id === message.id);
    const outcome = project.store.conversations.findOutcome(ledgerId, message.requestId ?? message.id);
    const ledger = conversationOf(project.store.getRun(ledgerId)) ?? { messages: [], outcomes: [] };
    return { message, delivery: input?.consumedAt ? 'consumed' : input?.deliveredAt ? 'delivered' : input ? 'queued' : 'not-delivered', ...(outcome ? { outcome } : {}),
      capacity: conversationCapacity(ledger, recipient ? inboxSlotsUsed(recipient) : undefined) };
  }
  /** The message `id` the ledger already holds, after reconciling it: an exact retry finds it. */
  private sentBefore(project: DelegationProject, root: RunRecord, id: string): ConversationMessage | undefined {
    this.currentConversation(project, root);
    return project.store.conversations.findMessage(root.id, id);
  }
  async send(caller: Caller, value: ConversationSendRequest): Promise<ConversationSendResult> {
    const request = conversationSendRequestSchema.parse(value);
    const initial = this.conversationPair(caller, request.recipientRunId, true);
    return this.serialized(`conversation:${initial.project.id}:${this.ledgerFor(initial, request).id}`, async () => {
      if (request.resume) await this.assertResumableWorkspace(caller, request);
      const resumeOverrides = request.resume ? await this.resolveResumeOverrides(caller, request) : undefined;
      return this.sendLocked(caller, request, resumeOverrides);
    });
  }
  /** A cancelled or session-less worker restarts from its worktree and branch (hearsay-tools/squawk#3337),
   *  so --resume proves both still exist before anything is accepted. */
  private async assertResumableWorkspace(caller: Caller, request: ConversationSendRequest): Promise<void> {
    const pair = this.conversationPair(caller, request.recipientRunId, true);
    const { project, recipient } = pair;
    // An exact retry returns its stored receipt, whatever became of the workspace since.
    if (this.sentBefore(project, this.ledgerFor(pair, request), request.id)) return;
    if (recipient.delegation?.role !== 'worker' || recipient.delegation.destroy || !freshWorkerSession(recipient) && recipient.status !== 'cancelled') return;
    if (['queued', 'running', 'waiting'].includes(recipient.status) && !isUsageLimitHold(recipient)) return;
    try {
      await workspaceKindOf(recipient).assertResumable(project.root, recipient);
    } catch (error) {
      throw new DelegationPolicyError('incompatible_state', `Worker worktree or branch is gone (${error instanceof Error ? error.message : String(error)}); --resume cannot restart it. Spawn a new worker with the follow-up instruction`);
    }
  }
  /** Validate and normalize same-runner `--model` / `--effort` overrides on `worker resume`. */
  private async resolveResumeOverrides(caller: Caller, request: ConversationSendRequest): Promise<{ model?: string; effort?: string } | undefined> {
    if (request.model === undefined && request.effort === undefined) return undefined;
    const pair = this.conversationPair(caller, request.recipientRunId, true);
    const { project, recipient } = pair;
    const root = this.ledgerFor(pair, request);
    if (this.sentBefore(project, root, request.id)) return undefined;
    this.assertSendScope(pair, request);
    sendAdmission(pair, request);
    const effortPin = parseDelegationEffort(request.effort);
    if (agentModelsLocked(project.root, process.env, project.home) && (request.model !== undefined || effortPin !== undefined)) {
      throw new DelegationPolicyError('invalid_input', AGENT_MODELS_LOCKED_ERROR);
    }
    const model = request.model === undefined ? undefined : await this.validateResumeModel(project, recipient, request.model);
    return { ...(model === undefined ? {} : { model }), ...(request.effort === undefined ? {} : { effort: effortPin ?? '' }) };
  }
  private resumeStepTarget(project: DelegationProject, recipient: RunRecord) {
    const untouched = isUntouchedCancelledRun(recipient);
    const sessionId = latestSessionStep(recipient.steps)?.sessionId;
    const stepId = continuationDefStep(project.store, recipient, sessionId, untouched)?.id;
    try {
      const identity = workerIdentity(project.store, project.root, recipient.id, stepId, project.home);
      const stepIdentity = identity ? (stepId === undefined ? identity : workerStepIdentity(identity, stepId)) : undefined;
      const runner = stepIdentity?.account.provider ?? recipient.runner;
      if (!runner) throw new DelegationPolicyError('incompatible_state', 'Worker runner identity is unavailable');
      const baseEnv = buildChildEnv({ backend: runner });
      const env = stepIdentity ? { ...baseEnv, ...boundWorkerAccountEnv(stepIdentity.account, baseEnv) } : baseEnv;
      return { runner, profileId: stepIdentity?.account.profileId ?? recipient.agentProfile ?? 'default', env };
    } catch (error) {
      if (error instanceof DelegationPolicyError) throw error;
      throw new DelegationPolicyError('incompatible_state', error instanceof Error ? error.message : 'Worker execution identity is unavailable');
    }
  }
  private async validateResumeModel(project: DelegationProject, recipient: RunRecord, requested: string): Promise<string> {
    const { runner, profileId, env } = this.resumeStepTarget(project, recipient);
    const native = await readAgentModelSettings(runner, project.root, env);
    let normalized;
    try { normalized = normalizeModelForBackend(runner, requested, { configuredProvider: native.provider }); }
    catch (error) { throw new DelegationPolicyError('invalid_input', error instanceof Error ? error.message : 'Invalid model'); }
    if (profileId === 'default') {
      await this.assertCatalogModel(runner, requested, normalized?.backendModel, normalized ? formatModelIdentity(normalized.identity) : undefined);
    }
    if (modelConflictsWithRunner(requested, runner)) {
      throw new DelegationPolicyError('invalid_input', `Model "${requested}" is incompatible with ${runner}`);
    }
    return normalized?.backendModel ?? requested;
  }
  /** Runs entirely under the ledger lock; mutable records are read at the queue head. */
  private sendLocked(caller: Caller, request: ConversationSendRequest, resumeOverrides?: { model?: string; effort?: string }): ConversationSendResult {
    const pair = this.conversationPair(caller, request.recipientRunId, true);
    const { project, sender, recipient } = pair;
    const root = this.ledgerFor(pair, request);
    this.assertSendScope(pair, request);
    const ledger = project.store.conversations;
    if (pair.relationship === 'peer') assertReplyDirection(ledger, sender.id, request, sender, recipient);
    const requestHash = createHash('sha256').update(JSON.stringify({ senderRunId: sender.id, ...request })).digest('hex');
    const state = this.currentConversation(project, root);
    const existing = ledger.findMessage(root.id, request.id);
    if (existing) return this.retrySend(pair, root, existing, requestHash);
    assertNewPeerSend(pair, request);
    const { original, settled } = sendRequestContext(ledger, root.id, request, sender, recipient);
    const now = new Date().toISOString();
    const { destroyed, resumable, resume, instruction } = sendAdmission(pair, request);
    // A new continuation is new worker work: the parent's switch gates it (hearsay-tools/cezarion#2784).
    if (resume) requireWorkersAllowed(root);
    const message = sendMessage(pair, request, requestHash, now, settled, { destroyed, resumable, resume, instruction });
    const enqueue = !destroyed && (!resumable || resume);
    // Open worker questions reserve ledger room for their replies (hearsay-tools/cezarion#505); the reply spends its
    // own. The reply is also always admitted to the worker's inbox, one past its soft 32-input
    // bound: while the question is pending nothing else there can drain, and a worker has at
    // most one pending question, so this admits at most one extra input.
    const answering = request.kind === 'reply' && !settled && !!original?.question;
    // An answer the worker can no longer receive (stopping, stopped, destroyed) would record
    // the question as replied while nothing delivers it; the human answers it instead.
    if (answering && !enqueue) throw new DelegationPolicyError('incompatible_state', 'The worker can no longer receive this answer; its question goes back to the human');
    if (answering && project.store.transcriptFacts.transcriptFacts(recipient.id).pendingAsk?.routedMessageId !== original.id) {
      throw new DelegationPolicyError('stale_question', 'Question is no longer open');
    }
    assertConversationCapacity(state, pair, request.kind, enqueue, request.kind === 'reply' && !settled, answering);
    const replied = withReplyOutcome(ledger, root.id, state, request, settled, now);
    const input = sendInput(pair, root, message, requestHash, now);
    const next = { messages: [...replied.messages, message], outcomes: replied.outcomes };
    this.commitSend(pair, root, next, input, resume, enqueue, resumeOverrides);
    try {
      projectConversationEvents(project.store, project.store.getRun(root.id)!);
      project.manager.reconcileWorkerWaits();
      if (enqueue) project.manager.deliverConversationInput(recipient.id);
    } catch {
      // The ledger and input already committed. Preserve their receipt; an exact retry repairs delivery.
    }
    return { ...this.conversationReceipt(project, root.id, message), effect: enqueue ? conversationSendEffectSchema.enum.applied : conversationSendEffectSchema.enum.refused };
  }
  private assertSendScope(pair: ConversationPair, request: ConversationSendRequest): void {
    const { project } = pair;
    if (request.resume && !(pair.relationship === 'family' && pair.relation === 'supervised')) {
      throw new DelegationPolicyError('denied_scope', 'Only an active parent may use --resume for its owned worker');
    }
    if (project.store.redaction.containsSessionSecret(JSON.stringify(request))) throw new DelegationPolicyError('invalid_input', 'Credentials cannot be included in delegated input');
  }
  private retrySend(pair: ConversationPair, root: RunRecord, existing: ConversationMessage, requestHash: string): ConversationSendResult {
    const { project, recipient } = pair;
    if (existing.requestHash !== requestHash) throw new DelegationPolicyError('invalid_input', 'Message ID payload conflict');
    try {
      projectConversationEvents(project.store, project.store.getRun(root.id)!);
      project.manager.reconcileWorkerWaits();
      if (recipient.agentInputs?.some(input => input.id === existing.id && !input.deliveredAt)) project.manager.deliverConversationInput(recipient.id);
    } catch {
      // Repair cannot revoke the stored receipt or turn an exact retry into a new send.
    }
    return { ...this.conversationReceipt(project, root.id, existing), effect: conversationSendEffectSchema.enum.unchanged };
  }
  private commitSend(pair: ConversationPair, root: RunRecord, next: ConversationState, input: AgentInput, resume: boolean, enqueue: boolean, resumeOverrides?: { model?: string; effort?: string }): void {
    const { project, recipient, relationship } = pair;
    const peer = relationship === 'peer';
    if (resume) {
      try { assertConversationIdFree(root, input, project.store.conversations, id => project.store.getRun(id), (runId, id) => project.store.eventLog.hasProjection(runId, id)); }
      catch (error) { if (error instanceof ConversationIdInUseError) throw new DelegationPolicyError('invalid_input', error.message); throw error; }
      const fresh = freshWorkerSession(recipient) ? `${FRESH_SESSION_NOTICE}\n` : '';
      const result = project.manager.continueRun(recipient.id, {
        text: `Your parent resumed this worker with a new instruction.\n${fresh}Agent conversation ${JSON.stringify({ id: input.id, ...input.conversation })}\n${input.text}`,
        ...(resumeOverrides?.model === undefined ? {} : { model: resumeOverrides.model }),
        ...(resumeOverrides?.effort === undefined ? {} : { effort: resumeOverrides.effort }),
      }, true, { rootId: root.id, state: next, input });
      if (!result.ok) throw new DelegationPolicyError('incompatible_state', `Worker was not resumed: ${result.error}. No message was accepted; ${result.next ?? 'resolve this condition and retry the same command'}`);
    } else commitAccepted(project.store, root.id, next, enqueue ? input : undefined, peer && !recipient.delegation);
  }
  async followUp(caller: Caller, value: ConversationSendRequest): Promise<ConversationSendResult> {
    if (value.kind !== 'follow-up') throw new DelegationPolicyError('invalid_input', 'Expected follow-up');
    return this.send(caller, value);
  }
  async reply(caller: Caller, value: ConversationSendRequest): Promise<ConversationSendResult> {
    if (value.kind !== 'reply') throw new DelegationPolicyError('invalid_input', 'Expected reply');
    return this.send(caller, value);
  }
  /**
   * One pair's history. A family pair reads its one ledger; a peer pair reads both roots' ledgers
   * and merges them in `(createdAt, id)` order, newest `CONVERSATION_PAGE_MESSAGES` first, with
   * `nextBefore` when older messages exist (spec § 2). A deleted peer leaves the caller's ledger.
   */
  async conversation(caller: Caller, value: ConversationInspectRequest): Promise<ConversationInspectResult> {
    const request = conversationInspectRequestSchema.parse(value);
    const { project, ledgers, self, other } = this.historyLedgers(caller, request.recipientRunId);
    for (const ledger of ledgers) {
      this.currentConversation(project, ledger);
      projectConversationEvents(project.store, project.store.getRun(ledger.id) ?? ledger);
    }
    const before = request.before === undefined ? undefined : decodeConversationCursor(request.before);
    const { messages, outcomes, older } = project.store.conversations.page(ledgers.map(ledger => ledger.id), [self, other], before, CONVERSATION_PAGE_MESSAGES);
    const inputs = project.store.getRun(caller.runId)?.agentInputs ?? [];
    const unread = messages.some(message => message.recipientRunId === caller.runId &&
      inputs.some(input => input.id === message.id && !input.deliveredAt));
    return { messages, outcomes,
      ...(older ? { nextBefore: encodeConversationCursor(messages[0]!) } : {}),
      ...(unread ? { hint: commandText(`This history includes unread messages. Run cez message inbox to receive and mark them delivered. Inbox will show them again intentionally; after acknowledgement, Squawk will not queue them again for normal end-of-turn delivery.`) } : {}) };
  }
  /** The ledgers a history read covers: the family's one, or each peer root's own while it exists.
   *  A peer whose history is being deleted, or is deleted, stays readable to a participant (spec § 2). */
  private historyLedgers(caller: Caller, otherId: string): { project: DelegationProject; ledgers: RunRecord[]; self: string; other: string } {
    let pair: ConversationPair | undefined;
    try { pair = this.conversationPair(caller, otherId); } catch (error) {
      if (!(error instanceof DelegationPolicyError) || error.code !== 'denied_scope') throw error;
    }
    if (pair?.relationship === 'family') return { project: pair.project, ledgers: [pair.root], self: caller.runId, other: otherId };
    const { project, self } = this.peerRecords(caller);
    const other = project.store.getRun(otherId);
    if (!pair && !takesPart(project.store.conversations, self, otherId)) throw new DelegationPolicyError('denied_scope', 'Worker scope denied');
    return { project, ledgers: [self, ...(isFamilyRecord(other) ? [other] : [])], self: self.id, other: otherId };
  }
  async inbox(caller: Caller): Promise<InboxReserveResult> {
    const project = this.context(caller);
    const run = project.store.getRun(caller.runId);
    if (!run || !grantsOf(run).message.length) throw new DelegationPolicyError('denied_scope', 'Worker scope denied');
    const selected: InboxEntry[] = [];
    let characters = 0;
    const reconciled = new Set<string>();
    const reconciledLedger = (ledger: RunRecord) => {
      if (!reconciled.has(ledger.id)) { this.currentConversation(project, ledger); reconciled.add(ledger.id); }
      return ledger.id;
    };
    for (const input of run.agentInputs ?? []) {
      if (!input.conversation || input.conversation.recipientRunId !== run.id || !project.manager.canClaimInboxInput(run.id, input.id)) continue;
      const found = input.conversation.relationship === 'peer' ? this.peerInboxEntry(project, run, input, reconciledLedger) : this.familyInboxEntry(caller, run, input, reconciledLedger);
      if (!found) continue;
      if (selected.length >= 32 || (selected.length > 0 && characters + found.message.text.length > 100_000)) break;
      characters += found.message.text.length;
      selected.push(found);
    }
    if (!selected.length) return { messages: [], outcomes: [] };
    const receipt = project.manager.reserveInboxInputs(run.id, caller.generation, selected.map(entry => entry.message.id));
    if (!receipt) return { messages: [], outcomes: [] };
    const claimed = new Set(receipt.inputIds);
    const returned = selected.filter(entry => claimed.has(entry.message.id));
    if (!returned.length) throw new DelegationPolicyError('incompatible_state', 'Inbox claim returned no messages');
    const outcomes = [...new Map(returned.flatMap(entry => entry.outcome ? [[entry.outcome.requestId, entry.outcome] as const] : [])).values()];
    return { messages: returned.map(entry => entry.message), outcomes,
      receiptId: receipt.receiptId, expiresAt: receipt.expiresAt };
  }
  /** A peer input addressed to the caller: its participation is the whole check (spec § 2, two
   *  levels). When the sender's ledger went with its deletion, the input still carries the message. */
  private peerInboxEntry(project: DelegationProject, run: RunRecord, input: AgentInput, reconciledLedger: (ledger: RunRecord) => string): InboxEntry | undefined {
    if (!grantsOf(run).message.includes('peer')) return undefined;
    const ledger = project.store.getRun(input.parentRunId);
    if (!ledger) { const message = orphanedPeerMessage(input); return message && { message }; }
    return isFamilyRecord(ledger) ? inboxEntryIn(project.store.conversations, reconciledLedger(ledger), input, run.id) : undefined;
  }
  /** A family input: the pair must still be admitted, as before peers existed. */
  private familyInboxEntry(caller: Caller, run: RunRecord, input: AgentInput, reconciledLedger: (ledger: RunRecord) => string): InboxEntry | undefined {
    let pair: ConversationPair;
    try { pair = this.conversationPair(caller, input.conversation!.senderRunId); } catch (error) {
      if (error instanceof DelegationPolicyError && error.code === 'denied_scope') return undefined;
      throw error;
    }
    return pair.relationship === 'family' ? inboxEntryIn(pair.project.store.conversations, reconciledLedger(pair.root), input, run.id) : undefined;
  }
  private inboxReceipt(caller: Caller, value: InboxReceiptRequest) {
    const { receiptId } = inboxReceiptRequestSchema.parse(value);
    const project = this.context(caller);
    const run = project.store.getRun(caller.runId);
    const members = run?.agentInputs?.filter(input => input.inboxClaim?.receiptId === receiptId && input.inboxClaim.generation === caller.generation) ?? [];
    if (!members.length || members.some(input => !input.conversation || input.conversation.recipientRunId !== caller.runId))
      throw new DelegationPolicyError('denied_scope', 'Worker scope denied');
    // A peer member is checked against the caller's own record only: a sender deleted between
    // reserve and acknowledge does not refuse the batch (spec § 2).
    for (const input of members) {
      if (input.conversation!.relationship === 'peer') this.peerRecords(caller);
      else this.conversationPair(caller, input.conversation!.senderRunId);
    }
    return { project, receiptId };
  }
  async ackInbox(caller: Caller, value: InboxReceiptRequest): Promise<InboxReceiptResult> {
    const { project, receiptId } = this.inboxReceipt(caller, value);
    try { return { receiptId, status: project.manager.acknowledgeInbox(caller.runId, caller.generation, receiptId) }; }
    catch { throw new DelegationPolicyError('incompatible_state', 'Inbox acknowledgement failed; retry the same receipt while it remains live'); }
  }
  async releaseInbox(caller: Caller, value: InboxReceiptRequest): Promise<InboxReceiptResult> {
    const { project, receiptId } = this.inboxReceipt(caller, value);
    try { return { receiptId, status: project.manager.releaseInbox(caller.runId, caller.generation, receiptId) }; }
    catch { throw new DelegationPolicyError('incompatible_state', 'Inbox release failed'); }
  }
  /** A request the caller sent, from its family ledger. A peer request needs only the caller's own
   *  record: wait and cancel still work after the peer's deletion (spec § 2). */
  private ownRequest(caller: Caller, requestId: string): { project: DelegationProject; root: RunRecord; message: ConversationMessage } {
    const project = this.context(caller); const sender = project.store.getRun(caller.runId);
    const root = familyRecordOf(sender, id => project.store.getRun(id));
    const found = isFamilyRecord(root) ? acceptedRequest(project.store.conversations.findMessage(root.id, requestId)) : undefined;
    const message = found?.senderRunId === caller.runId ? found : undefined;
    if (!message) throw new DelegationPolicyError('denied_scope', 'Worker scope denied');
    if (message.relationship === 'peer') return { ...this.peerRecords(caller), root: root!, message };
    const pair = this.conversationPair(caller, message.recipientRunId);
    if (pair.relationship !== 'family') throw new DelegationPolicyError('denied_scope', 'Worker scope denied');
    return { project: pair.project, root: pair.root, message };
  }
  async cancelRequest(caller: Caller, value: ConversationCancelRequest): Promise<RequestOutcome> {
    const { requestId } = conversationCancelRequestSchema.parse(value);
    const { project, root } = this.ownRequest(caller, requestId);
    const state = this.currentConversation(project, root);
    const existing = project.store.conversations.findOutcome(root.id, requestId);
    if (existing) {
      projectConversationEvents(project.store, project.store.getRun(root.id)!); project.manager.reconcileWorkerWaits();
      return existing;
    }
    const outcome: RequestOutcome = { requestId, status: 'cancelled', observedAt: new Date().toISOString() };
    project.store.commitConversation(root.id, { ...state, outcomes: [...state.outcomes, outcome] });
    projectConversationEvents(project.store, project.store.getRun(root.id)!); project.manager.reconcileWorkerWaits();
    return outcome;
  }
  async waitRequests(caller: Caller, value: RequestWaitRequest) {
    const request = requestWaitRequestSchema.parse(value);
    for (const id of request.requestIds) this.ownRequest(caller, id);
    const project = this.context(caller);
    const wait = project.manager.registerRequestWait(caller.runId, request);
    return { wait, instruction: `Wait ${wait.id} registered until ${wait.deadline}. End your turn now to release capacity. Squawk resumes you when ${wait.mode === 'all' ? 'every selected request settles' : 'a selected request settles'} or at the deadline. Messages also wake you and keep this wait open; end your turn to keep waiting. Your other waits stay open beside it.` };
  }
  /** `cez message wait --peer` (hearsay-tools/cezarion#1995): the manager checks each peer through
   *  the relationship resolver, so a worker or a non-peer is `denied_scope`. */
  async waitPeers(caller: Caller, value: PeerWaitRequest) {
    const request = peerWaitRequestSchema.parse(value);
    const project = this.context(caller);
    const wait = project.manager.registerPeerWait(caller.runId, request, 'cez-message-wait');
    return { wait: peerWaitView(wait), instruction: `Wait ${wait.id} registered until ${wait.deadline}. End your turn now to release capacity. Squawk resumes you when a selected task messages you or settles, or at the deadline. Human and worker messages also wake you and keep this wait open; end your turn to keep waiting. Your other waits stay open beside it.` };
  }
  async spawn(caller: Caller, value: WorkerSpawnRequest) {
    const request = workerSpawnRequestSchema.parse(value);
    const initial = this.context(caller);
    return this.serialized(`parent:${initial.id}:${caller.runId}`, async () => {
      const project = this.context(caller);
      const parent = project.store.getRun(caller.runId);
      authorizeSpawnReplay(caller, parent, project.id);
      const family = familyRecordOf(parent, id => project.store.getRun(id));
      if (!family) throw new DelegationPolicyError('denied_scope', 'Worker scope denied');
      if (project.store.redaction.containsSessionSecret(JSON.stringify(request))) throw new DelegationPolicyError('invalid_input', 'Credentials cannot be included in delegated input');
      // A spawn that names no workspace plans the first kind the caller's grant allows.
      const choice = request.workspace ?? workspaceChoiceOf(defaultSpawnKind(parent)!);
      const refusal = sharedSpawnRefusal({ ...request, workspace: choice }) ?? (choice === 'isolated' && request.baseline === undefined ? ISOLATED_BASELINE_REFUSAL : undefined);
      if (refusal) throw new DelegationPolicyError('invalid_input', refusal);
      const requestHash = spawnRequestHash(request, choice);
      const replayed = replayedSpawn(project, family, parent, request.requestId, requestHash);
      if (replayed) return replayed;
      const kindId = WORKSPACE_CHOICES[choice];
      authorizeSpawn(caller, parent, project.id, id => project.store.getRun(id), kindId);
      const catalog = await resolveSpawnWorkflow(project, request);
      const resolvedSteps = await resolveSpawnSteps(project.manager, parent.id, request, catalog, (step, settings) => this.validateModels(request, [{ step, settings }]));
      if (request.skill !== undefined) {
        const worker = resolvedSteps[0]!.settings;
        const list = await project.manager.runnerSkills({ runner: worker.runner, cwd: project.root, accountHome: worker.accountBinding?.homePath });
        const resolved = resolveRunnerSkill(list.skills, { id: request.skill }, { runner: worker.runner, account: worker.agentProfile, cwd: project.root });
        if (resolved.error !== undefined) throw new DelegationPolicyError('invalid_input', resolved.error);
      }
      // Run-level fields hold the first agent step (cockpit columns, pre-#452 evidence readers);
      // the per-step list is what each launch binds.
      const first = resolvedSteps[0]!;
      const settings = first.settings;
      const identity = acceptedWorkerIdentitySchema.parse({ kind: 'accepted', ...stepIdentityFields(first),
        steps: resolvedSteps.map(entry => ({ stepId: entry.step.id, ...stepIdentityFields(entry) })) });
      // A root's directory is its session's, as the engine captured it at launch; a worker's is the
      // one its record names (`recordedDirectory`), which nothing inside its session can move.
      const hostDirectory = parent.id === family.id ? settings.cwd : recordedDirectory(parent, project.root);
      const baselineSha = await resolveWorkerBaseline(project.root, hostDirectory, request.baseline ?? 'parent-head');
      const kind = workspaceKinds[kindId];
      const workspace = await kind.plan({ repoRoot: project.root, workerId: randomUUID(), baselineSha, hostRunId: parent.id, hostDirectory });
      const prepared = request.context === undefined ? undefined : await kind.prepareContext({
        repoRoot: project.root, dataDir: projectPaths(project.root).write, parentId: parent.id, workspace,
        parentCwd: hostDirectory, context: request.context, containsSecret: text => project.store.redaction.containsSessionSecret(text),
      });
      return acceptSpawnedWorker({
        project, parent, family, request, catalog, resolvedSteps, settings, identity, workspace, baselineSha, requestHash, prepared,
        current: () => this.context(caller), caller,
      });
    });
  }
  async list(caller: Caller, query: WorkerListQuery = {}): Promise<WorkerListPage> {
    const project = this.context(caller);
    const parent = project.store.getRun(caller.runId);
    authorizeWorkerList(caller, parent, project.id);
    const receipts = inspectableReceipts(parent, familyRecordOf(parent, id => project.store.getRun(id)));
    const workers: WorkerListPage['workers'] = [];
    const offset = Number(query.offset ?? 0);
    const end = Math.min(offset + 32, receipts.length);
    for (const receipt of receipts.slice(offset, end)) {
      const worker = project.store.getRun(receipt.workerId);
      // Deleted histories have no resources to supervise. Never expose an unrelated receipt target.
      if (worker?.delegation?.role !== 'worker' || !mayOperate(parent, worker, 'inspect')) continue;
      const inspection = await this.inspect(caller, { workerId: worker.id });
      workers.push({ workerId: inspection.workerId, parentRunId: inspection.parentRunId,
        ...(inspection.supervisorRunId === undefined ? {} : { supervisorRunId: inspection.supervisorRunId }),
        status: inspection.status, workspace: inspection.workspace,
        ...(inspection.hold ? { hold: inspection.hold } : {}),
        ...(inspection.destroy ? { destroy: inspection.destroy } : {}), revision: workerRevision(worker),
        settled: inspection.settled,
        destroyed: worker.delegation.destroy?.phase === 'complete' });
    }
    return { workers, ...(end < receipts.length ? { nextOffset: end } : {}) };
  }
  async inspect(caller: Caller, params: WorkerParams): Promise<WorkerInspection> {
    const { project, worker, parent } = this.target(caller, params, 'inspect');
    if (worker.delegation?.role !== 'worker') throw new DelegationPolicyError('denied_scope', 'Worker scope denied');
    project.manager.settleOrphanedWorkerExecution(worker.id); // #469: an orphan that died after recovery settles
    const outcome = workerOutcome(worker, new Date().toISOString());
    const wait = this.inspectedWait(parent, worker.id);
    const completion = completionWaitEntry(parent.waits, worker.id);
    const completionWait = completion ? workerCompletionWaitProjection(completion, parent) : undefined;
    const hold = usageLimitHoldOf(worker);
    const activeStep = workerContinuationStep(worker, isUntouchedCancelledRun(worker));
    const backend = activeStep?.runner ?? worker.runner;
    const model = activeStep ? activeStep.model : worker.model;
    const effort = activeStep ? activeStep.effort : worker.effort;
    return { workerId: worker.id, parentRunId: worker.delegation.parentRunId,
      ...(worker.delegation.supervisorRunId === undefined ? {} : { supervisorRunId: worker.delegation.supervisorRunId }),
      status: worker.status, workspace: worker.delegation.workspace,
      settled: workerObservation(worker, project.store.workerExecutions.readWorkerExecution(worker.id)).settled,
      ...(backend === undefined ? {} : { backend }), ...(model === undefined ? {} : { model }),
      ...(effort === undefined ? {} : { effort }), ...(hold ? { hold } : {}),
      ...(worker.delegation.context === undefined ? {} : { inputs: worker.delegation.context.inputs }),
      ...(worker.currentStepId === undefined ? {} : { currentStepId: worker.currentStepId }),
      ...(wait ? { wait } : {}), ...(completionWait ? { completionWait } : {}), ...(worker.delegation.destroy ? { destroy: workerDestroyView(worker) } : {}), ...(outcome ? { outcome } : {}),
      scope: workerExecutionsOf(project.store).scopes.describe() };
  }
  /** The wait an inspection shows: the newest open or owed list wait naming the worker, in the
   *  legacy `WorkerWait` shape (hearsay-tools/cezarion#1235). Squawk's completion wait carries no
   *  deadline, which that shape requires, so inspection shows it as `completionWait`
   *  (hearsay-tools/cezarion#1301). */
  private inspectedWait(parent: RunRecord, workerId: string): WorkerWait | undefined {
    const entry = (parent.waits ?? [])
      .filter((wait): wait is DeadlinedTaskWaitEntry =>
        wait.kind === 'task' && wait.relation === 'supervised' && WAIT_KINDS.task.hasDeadline(wait) && wait.ids.includes(workerId))
      .at(-1);
    return entry ? workerWaitEntryToLegacy(entry) : undefined;
  }
  /** A result is kept where the family keeps results: on the record of the task that holds the receipts. */
  async collect(caller: Caller, params: WorkerParams): Promise<WorkerCollectedResult> {
    const project = this.context(caller);
    const { workerId } = workerParamsSchema.parse(params);
    const parent = project.store.getRun(caller.runId);
    const worker = project.store.getRun(workerId);
    const familyOf = () => familyRecordOf(project.store.getRun(caller.runId), id => project.store.getRun(id));
    const family = familyOf();
    if (!worker) {
      const retained = family && project.store.workerResults.readDeletedWorkerResult(family.id, workerId);
      authorizeRetainedResult(caller, parent, project.id, workerId, retained, family);
      const evidence = await revalidateRetainedWorkerResult(project.root, retained!, project.store.claims.sourceDataDir(family!.id));
      const current = familyOf();
      authorizeRetainedResult(caller, project.store.getRun(caller.runId), project.id, workerId, current && project.store.workerResults.readDeletedWorkerResult(current.id, workerId), current);
      return project.store.workerResults.commitWorkerResult(current!.id, evidence, project.store.workerResults.readWorkerResultDiff(current!.id, workerId));
    }
    authorizeWorker(caller, worker, 'inspect', parent, project.id);
    if (!family) throw new DelegationPolicyError('denied_scope', 'Worker scope denied');
    project.manager.settleOrphanedWorkerExecution(workerId); // #469: before `settled` is computed
    if (receiptsOf(family).some(receipt => receipt.workerId === workerId && receipt.deletion?.phase === 'pending')) {
      const retained = project.store.workerResults.readWorkerResult(family.id, workerId);
      if (!retained || !project.store.retention.canDeleteRun(workerId)) throw new DelegationPolicyError('incompatible_state', 'Worker history deletion evidence is unavailable');
      const evidence = await revalidateRetainedWorkerResult(project.root, retained, project.store.claims.sourceDataDir(family.id));
      if (!project.store.retention.canDeleteRun(workerId)) throw new DelegationPolicyError('incompatible_state', 'Worker history changed during collection');
      return project.store.workerResults.commitWorkerResult(family.id, evidence, project.store.workerResults.readWorkerResultDiff(family.id, workerId), { retainOnParent: true });
    }
    // Store records preserve object references. Copy before yielding to Continue or cleanup.
    const snapshot = structuredClone(worker);
    const evidence = await collectWorkerEvidence(project.root, project.store, snapshot);
    const current = this.target(caller, params, 'inspect');
    if (current.project !== project || workerRevision(current.worker) !== workerRevision(snapshot) ||
      current.worker.status !== snapshot.status || JSON.stringify(current.worker.delegation) !== JSON.stringify(snapshot.delegation)) {
      throw new DelegationPolicyError('incompatible_state', 'Worker changed during collection; collect the current execution again');
    }
    // Private completion can arrive during evidence I/O without changing the public revision.
    const observation = workerObservation(current.worker, project.store.workerExecutions.readWorkerExecution(workerId));
    // Only the worker's direct supervisor acknowledges a settled revision (D1, hearsay-tools/squawk#4628).
    const acknowledge = caller.runId === supervisorIdOf(current.worker) && observation.settled;
    return project.store.workerResults.commitWorkerResult(family.id, { ...evidence.result, ...observation }, evidence.diffSnapshot, { acknowledge });
  }
  async steer(caller: Caller, params: WorkerParams, value: WorkerSteerRequest) {
    const request = workerSteerRequestSchema.parse(value);
    const { project, worker } = this.target(caller, params, 'steer');
    if (project.store.redaction.containsSessionSecret(request.text)) throw new DelegationPolicyError('invalid_input', 'Credentials cannot be included in delegated input');
    // `parentRunId` names the family record, as every agent input of a family does.
    const state = project.manager.steerWorker(worker.id, { id: randomUUID(), source: 'agent', parentRunId: familyRecordOf(worker, id => project.store.getRun(id))?.id ?? caller.runId, text: request.text, createdAt: new Date().toISOString() });
    return { workerId: worker.id, state };
  }
  async answer(caller: Caller, params: WorkerParams, value: WorkerAnswerRequest): Promise<WorkerAnswerResult> {
    const request = workerAnswerRequestSchema.parse(value);
    const project = this.context(caller);
    const { workerId } = workerParamsSchema.parse(params);
    const supervisor = project.store.getRun(caller.runId);
    const target = project.store.getRun(workerId);
    authorizeSupervisorAnswer(caller, target, supervisor, project.id);
    if (project.store.redaction.containsSessionSecret(request.text)) {
      throw new DelegationPolicyError('invalid_input', 'Credentials cannot be included in delegated input');
    }
    const result = project.manager.answerPendingQuestion(target!.id, {
      text: request.text,
      source: 'parent',
      askSeq: request.askSeq,
      ...(request.id === undefined ? {} : { answerInputId: request.id }),
    });
    if (!result.ok) {
      if (result.code === 'stale_question') throw new DelegationPolicyError('stale_question', result.error);
      if (result.code === 'not_found') throw new DelegationPolicyError('denied_scope', 'Worker scope denied');
      throw new DelegationPolicyError('incompatible_state', result.error);
    }
    return { workerId: target!.id, askSeq: result.askSeq, state: result.state };
  }
  async stop(caller: Caller, params: WorkerParams) {
    const { project, worker } = this.target(caller, params, 'stop');
    return project.manager.requestWorkerStop(worker.id);
  }
  /** A line window of the worker's full final message: the text `collect` cuts at 4000 characters (hearsay-tools/squawk#4556). */
  async summary(caller: Caller, params: WorkerParams, value: WorkerSummaryRequest): Promise<WorkerSummaryPage> {
    const request = workerSummaryRequestSchema.parse(value);
    const { project, worker } = this.target(caller, params, 'inspect');
    const message = finalWorkerMessage(worker, await project.store.eventLog.readEventsAsync(worker.id));
    if (!message) throw new DelegationPolicyError('incompatible_state', 'Worker has no final message yet');
    return { workerId: worker.id, revision: workerRevision(worker), source: message.source, seq: message.seq,
      ...summaryPage(project.store.redaction.redactText(message.text), request.offset, request.limit) };
  }
  async diff(caller: Caller, params: WorkerParams) {
    const { project, worker } = this.target(caller, params, 'diff');
    return workspaceKindOf(worker).readDiff(project.root, worker);
  }
  async wait(caller: Caller, value: WorkerWaitRequest) {
    const request = workerWaitRequestSchema.parse(value);
    for (const workerId of request.workerIds) this.target(caller, { workerId }, 'wait');
    const project = this.context(caller);
    const wait = project.manager.registerWorkerWait(caller.runId, request);
    return { wait, instruction: `Wait ${wait.id} registered until ${wait.deadline}. End your turn now to release capacity. Squawk resumes you when ${wait.mode === 'all' ? 'all selected workers settle' : 'a selected worker settles'} or at the deadline. Messages also wake you and keep this wait open; end your turn to keep waiting. Your other waits stay open beside it.` };
  }
  async cancelWait(caller: Caller, value: WorkerCancelWaitRequest) {
    const { waitId } = workerCancelWaitRequestSchema.parse(value);
    const project = this.context(caller);
    const sender = project.store.getRun(caller.runId);
    const entries = [...sender?.waits ?? [], ...sender?.lastWaits ?? []];
    const supervisorId = supervisorIdOf(sender);
    // hearsay-tools/cezarion#1235: a supervised task's request wait is a list entry, open or settled,
    // and is checked through its supervisor pair whatever operate grant the task holds.
    const wait = supervisorId === undefined ? undefined : entries.find(entry => entry.id === waitId && entry.kind === 'request');
    const requestIds = wait?.kind === 'request' ? wait.requestIds : [];
    if (supervisorId !== undefined) this.conversationPair(caller, supervisorId);
    for (const requestId of requestIds) this.ownRequest(caller, requestId);
    // Any other wait is on tasks or peers: the `wait` grant covers it.
    if (!requestIds.length) authorizeCancelWait(caller, sender, project.id);
    // A peer task wait is cancelled through the list too (hearsay-tools/cezarion#1995).
    if (entries.some(entry => entry.id === waitId && entry.kind === 'task' && entry.relation === 'peer')) {
      return { wait: peerWaitView(project.manager.cancelPeerWait(caller.runId, waitId)) };
    }
    return { wait: project.manager.cancelWorkerWait(caller.runId, waitId) };
  }
  async destroy(caller: Caller, params: WorkerParams, options: DestroyOptions = {}) {
    const { project, worker } = this.target(caller, params, 'destroy');
    return this.cleanupFor(project).request(worker.id, () => this.target(caller, params, 'destroy').worker, options);
  }
  /** Existing human HTTP authority, bound to its resolved project; never mint a pretend agent caller. */
  async destroyForHuman(projectId: string, workerId: string, options: DestroyOptions = {}) {
    const project = this.projects.get(projectId);
    if (!project) throw new DelegationPolicyError('denied_scope', 'Worker scope denied');
    const check = () => {
      const worker = project.store.getRun(workerId);
      if (this.projects.get(projectId) !== project || worker?.delegation?.role !== 'worker' || worker.delegation.workspace.ownerRunId !== workerId) throw new DelegationPolicyError('denied_scope', 'Worker scope denied');
      return worker;
    };
    check();
    return this.cleanupFor(project).request(workerId, check, options);
  }
}

/** No agent session was recorded, so a resume starts a fresh one (hearsay-tools/squawk#3337). */
export const freshWorkerSession = (run: RunRecord): boolean => !run.steps.some(step => step.sessionId);
export const FRESH_SESSION_NOTICE = 'Your earlier agent session is lost. Your work so far is in this worktree: read its files and its branch commits (git log) before you continue.';

