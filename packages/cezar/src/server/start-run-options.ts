import type { Home } from '../home/home.ts';
/**
 * The option resolution behind `POST /runs` (hearsay-tools/cezarion#1635).
 *
 * Each helper settles one option group of a start request and answers either its value or a
 * `StartRunRefusal` — the status and `{ error }` text the route sends. The handler in
 * `server.ts` calls them in the order a body meets its refusals, so the first refusal a body
 * hits is the one it gets. None of them touches a route or a Hono context: the route stays in
 * its family chain, which is what keeps it in `AppType`.
 */
import { controlLocation } from '@open-mercato/cezar-contract/control-locations';
import { AGENT_MODELS_LOCKED_ERROR, agentModelsLocked } from '../core/agent-model-policy.ts';

import type { ProviderId } from '../core/provider-auth.ts';
import type { AccountScope } from './run-accounts.ts';
import { clientRequestHash, type ClientRequestPayload } from '../runs/client-request.ts';
import type { RunRecord } from '../runs/store.ts';
import type { RunQueries } from '../runs/ports.ts';
import { loadWorkflows } from '../workflows/load.ts';
import type { RunManager } from '../workflows/run.ts';
import { toPastedContent } from '../workflows/pasted-content.ts';
import type { StartRunInput } from '../workflows/run/types.ts';
import { plannedWorkflow, workflowStepSchema, stepsIssue, type WorkflowDef, type WorkflowStepDef } from '../workflows/types.ts';
import type { WorkspaceProject } from '../workspace/config.ts';
import { taskWebhooks } from '../workspace/webhooks.ts';
import { providersRequiredByWorkflow } from './provider-action-gate.ts';
import { registeredRunnerId, resolveRunnerId, savedRunnerRegistration } from '../core/runner-registry.ts';

/** A refusal `POST /runs` answers as `{ error }` with this status. */
export interface StartRunRefusal {
  error: string;
  status: 400 | 404 | 409;
}

/** The id a retry carries and the fingerprint of its payload (#504). */
export interface ClientRequest {
  id: string;
  hash: string;
}

export const WEBHOOKS_UNAVAILABLE_ERROR = 'Webhooks are not available on this cockpit';

export const NO_WEBHOOK_ERROR =
  `this project has no task webhook — add a webhook with Task notifications on in ${controlLocation('webhooks')}, or start without notify`;

const REQUEST_ID_CONFLICT_ERROR = 'request id payload conflict';

/** The provider gate: the message that refuses a start, or `null` when every provider is usable. */
type ProviderActionError = (required: readonly ProviderId[], scope?: AccountScope) => Promise<string | null>;

/** Resolves an account id for a provider; a dangling id comes back as an `{ error }`. */
type ProfileResolver = (provider: ProviderId, profileId?: string) => Promise<{ profile: unknown } | { error: string }>;

/** The project registry entry for a project id. */
type RegistryLookup = (projectId: string) => Promise<WorkspaceProject | undefined>;

/** The options of a start request that become the run's input. */
type StartRunOptions = Omit<StartRunInput, 'images' | 'stackedImages' | 'automation' | 'automationTrigger' | 'runner'> & {
  /** A runner id the route's runner check admitted. */
  runner?: string | undefined;
  images?: Parameters<typeof toPastedContent>[0][] | undefined;
  steps?: Array<WorkflowStepDef & { skillPath?: string | undefined }> | undefined;
};

/**
 * Normalize and validate task-actor-extended start fields (`workspace`, `baseline`, `context`) on
 * an operator `POST /runs` request. Maps `workspace: 'owned' | 'project'` into `worktree` so both
 * `clientRequestOf` and `startRunInput` use the effective choice, and refuses task-actor-only
 * fields or conflicting `workspace`/`worktree` combinations with 400.
 */
export function normalizeOperatorStartOptions<
  T extends {
    worktree?: boolean | undefined;
    workspace?: 'owned' | 'shared' | 'project' | undefined;
    baseline?: string | undefined;
    context?: unknown;
  },
>(body: T): { body: T } | StartRunRefusal {
  if (body.baseline !== undefined) {
    return { error: 'baseline is only supported for supervised tasks started by a task actor', status: 400 };
  }
  if (body.context !== undefined) {
    return { error: 'context is only supported for supervised tasks started by a task actor', status: 400 };
  }
  if (body.workspace === undefined) return { body };
  if (body.workspace === 'shared') {
    return { error: 'workspace "shared" is only supported for supervised tasks started by a task actor; use "owned" or "project"', status: 400 };
  }
  const mappedWorktree = body.workspace === 'owned';
  if (body.worktree !== undefined && body.worktree !== mappedWorktree) {
    return { error: `workspace "${body.workspace}" conflicts with worktree=${String(body.worktree)}`, status: 400 };
  }
  return { body: { ...body, worktree: mappedWorktree } };
}

/** The request id and payload hash of an idempotent start; none when the body carries no id. */
export function clientRequestOf(body: ClientRequestPayload & { clientRequestId?: string | undefined }): ClientRequest | undefined {
  return body.clientRequestId ? { id: body.clientRequestId, hash: clientRequestHash(body) } : undefined;
}

/**
 * A retry only retrieves a persisted result: mutable start prerequisites (workflow, provider,
 * account and model policy) must not invalidate an already accepted request. The same payload
 * answers the existing run; a different one is a conflict; no match lets the start go on.
 */
export function replayedRun(
  store: Pick<RunQueries, 'findRunByClientRequestId'>,
  request: ClientRequest,
): { run: RunRecord } | StartRunRefusal | undefined {
  const existing = store.findRunByClientRequestId(request.id);
  if (!existing) return undefined;
  if (existing.clientRequestHash !== request.hash) return { error: REQUEST_ID_CONFLICT_ERROR, status: 409 };
  return { run: existing };
}

/** A model or effort pin is refused while the project's models are locked. */
export function modelLockRefusal(
  repoRoot: string,
  pins: { model?: string | undefined; effort?: string | undefined },
  home: Home,
): StartRunRefusal | undefined {
  if (!agentModelsLocked(repoRoot, process.env, home)) return undefined;
  return pins.model?.trim() || pins.effort?.trim() ? { error: AGENT_MODELS_LOCKED_ERROR, status: 409 } : undefined;
}

/** The workflow a start runs: an inline chain (spec 008) or a saved workflow found by name. */
export async function resolveStartWorkflow(
  repoRoot: string,
  choice: { workflow?: string | undefined; steps?: WorkflowStepDef[] | undefined },
): Promise<{ workflow: WorkflowDef } | StartRunRefusal> {
  if (choice.steps) {
    // Inline chain: an approved plan runs as an ad-hoc workflow.
    const issue = stepsIssue(choice.steps);
    return issue ? { error: issue, status: 400 } : { workflow: plannedWorkflow(choice.steps.map(step => workflowStepSchema.parse(step))) };
  }
  const { workflows } = await loadWorkflows(repoRoot);
  const workflow = workflows.find((w) => w.name === choice.workflow);
  return workflow ? { workflow } : { error: `unknown workflow: ${choice.workflow}`, status: 404 };
}

/** A start whose workflow needs a provider that is disabled or unavailable is refused. */
export async function providerGateRefusal(
  providerActionError: ProviderActionError,
  workflow: WorkflowDef,
  runner: string,
  scope?: AccountScope,
): Promise<StartRunRefusal | undefined> {
  // A preserved unknown id executes as the default runner. A registered id, and an unsealed read, stay as written.
  const executing = savedRunnerRegistration(runner) === false ? resolveRunnerId(runner) : runner;
  const picks = scope?.picks;
  const resolvedScope = picks && picks[executing] === undefined && picks[runner] !== undefined
    ? { ...scope, picks: { ...picks, [executing]: picks[runner] } }
    : scope;
  const blocked = await providerActionError(providersRequiredByWorkflow(workflow, executing), resolvedScope);
  return blocked ? { error: blocked, status: 409 } : undefined;
}

/**
 * A composer override names an account the user just picked, so a stale id (deleted since the
 * page loaded) is answered honestly instead of quietly running on the default — the opposite of
 * how RESOLUTION treats a dangling reference, and deliberately so: a run replaying a stored id
 * has no better answer than the default, a user does.
 */
export async function agentProfileRefusal(
  resolveProfile: ProfileResolver,
  runner: string,
  agentProfile: string | undefined,
): Promise<StartRunRefusal | undefined> {
  if (agentProfile === undefined) return undefined;
  const account = await resolveProfile(savedRunnerRegistration(runner) === false ? resolveRunnerId(runner) : runner, agentProfile);
  return 'error' in account ? { error: account.error, status: 400 } : undefined;
}

/**
 * Task webhook (#589, hearsay-tools/squawk#4569): refuse `notify: true` when the webhooks
 * feature is absent (`capabilities.webhooks !== true`), before checking whether this project
 * has a configured task webhook.
 */
export async function notifyRefusal(
  notify: boolean | undefined,
  projectId: string,
  projectRegistryEntry: RegistryLookup,
  capabilities?: () => Readonly<Record<string, boolean | undefined>>,
): Promise<StartRunRefusal | undefined> {
  if (notify !== true) return undefined;
  if (capabilities && capabilities().webhooks !== true) {
    return { error: WEBHOOKS_UNAVAILABLE_ERROR, status: 400 };
  }
  const entry = await projectRegistryEntry(projectId).catch(() => undefined);
  return taskWebhooks(entry).length === 0 ? { error: NO_WEBHOOK_ERROR, status: 400 } : undefined;
}

/** The input the manager starts the run with: the start options, attachments converted. */
export function startRunInput(body: StartRunOptions): StartRunInput {
  const images = body.images?.map(toPastedContent);
  return {
    task: body.task,
    ...(body.steps?.some(step => step.skillPath !== undefined) ? {
      skillPaths: Object.fromEntries(body.steps.filter(step => step.skillPath !== undefined).map(step => [step.id, step.skillPath!])),
    } : {}),
    notify: body.notify,
    model: body.model,
    effort: body.effort,
    runner: body.runner === undefined ? undefined : registeredRunnerId(body.runner),
    agentProfile: body.agentProfile,
    images,
    systemPrompt: body.systemPrompt,
    worktree: body.worktree,
    autonomous: body.autonomous,
    archiveWhenDone: body.archiveWhenDone,
    autoMergePr: body.autoMergePr,
    allowWorkers: body.allowWorkers,
    allowMessaging: body.allowMessaging,
  };
}

/**
 * Starts the run. A retry that carries an id starts through the manager's own lookup and create,
 * so a concurrent first request that missed the early lookup still creates exactly one run
 * (#504): 201 for the run it created, 200 for the one it found, a conflict for another payload.
 */
export function launchRun(
  manager: Pick<RunManager, 'startRun' | 'startRunIdempotent'>,
  workflow: WorkflowDef,
  input: StartRunInput,
  clientRequest: ClientRequest | undefined,
): { run: RunRecord; status: 200 | 201 } | StartRunRefusal {
  if (!clientRequest) return { run: manager.startRun(workflow, input), status: 201 };
  const result = manager.startRunIdempotent(workflow, input, clientRequest);
  if ('conflict' in result) return { error: REQUEST_ID_CONFLICT_ERROR, status: 409 };
  return { run: result.run, status: result.created ? 201 : 200 };
}

export async function startOperatorRun(
  project: { id: string; root: string; manager: Pick<RunManager, 'startRun' | 'startRunIdempotent'>; store: { queries: Pick<RunQueries, 'findRunByClientRequestId'> } },
  parsedBody: StartRunOptions & ClientRequestPayload & {
    clientRequestId?: string | undefined;
    workflow?: string | undefined;
    workspace?: 'owned' | 'shared' | 'project' | undefined;
    baseline?: string | undefined;
    context?: unknown;
  },
  deps: {
    home: Home;
    defaultRunner: (repoRoot: string, home: Home) => Promise<string>;
    providerActionError: ProviderActionError;
    resolveWorkspaceProfile: ProfileResolver;
    projectRegistryEntry: RegistryLookup;
    capabilities: () => Readonly<Record<string, boolean | undefined>>;
  },
): Promise<{ run: RunRecord; status: 200 | 201 } | StartRunRefusal> {
  const normalized = normalizeOperatorStartOptions(parsedBody);
  if ('error' in normalized) return normalized;
  const body = normalized.body;
  const { id: projectId, root: repoRoot, manager, store } = project;
  const clientRequest = clientRequestOf(body);
  if (clientRequest) {
    const replay = replayedRun(store.queries, clientRequest);
    if (replay && 'error' in replay) return replay;
    if (replay) return { run: replay.run, status: 200 as const };
  }
  const locked = modelLockRefusal(repoRoot, body, deps.home);
  if (locked) return locked;
  const resolved = await resolveStartWorkflow(repoRoot, body);
  if ('error' in resolved) return resolved;
  const { workflow } = resolved;
  const runner = body.runner === undefined ? await deps.defaultRunner(repoRoot, deps.home) : registeredRunnerId(body.runner);
  const blocked = await providerGateRefusal(deps.providerActionError, workflow, runner, { repoRoot, picks: { [runner]: body.agentProfile } });
  if (blocked) return blocked;
  const badProfile = await agentProfileRefusal(deps.resolveWorkspaceProfile, runner, body.agentProfile);
  if (badProfile) return badProfile;
  const noWebhook = await notifyRefusal(body.notify, projectId, deps.projectRegistryEntry, deps.capabilities);
  if (noWebhook) return noWebhook;
  return launchRun(manager, workflow, startRunInput(body), clientRequest);
}
