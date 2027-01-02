import { beginArrival, MaintenanceStateUnavailable } from '../core/maintenance-admission.ts';
import { createHash, randomUUID } from 'node:crypto';
import { realpath } from 'node:fs/promises';
import type { z } from 'zod';
import type { createRunInputSchema } from '@open-mercato/cezar-contract/runs';
import {
  WORKSPACE_CHOICES,
  sharedSpawnRefusal,
  type WorkerWorkspace,
} from '@open-mercato/cezar-contract/delegation';
import { readAgentModelSettings } from '../agent-config/models.ts';
import { DelegationPolicyError } from '../core/delegation-error.ts';
import { parseDelegationEffort } from '../core/effort.ts';
import { acceptedWorkerIdentitySchema, workerContextHash, workerWorkflowHash } from '../core/execution-identity.ts';
import { resolveRunnerSkill } from '../core/runner-skill-reference.ts';
import type { SessionProject } from '../core/session-controller.ts';
import type { Caller } from '../core/session-credentials.ts';
import {
  authorizeTaskSpawn,
  authorizeTaskSpawnReplay,
  denyTaskScope,
  workspaceChoiceOf,
} from '../core/task-actor-policy.ts';
import {
  registeredTaskSpawnWorkspaces,
  type TaskSpawnPreparedContext,
  type TaskSpawnWorkspaces,
} from '../core/task-spawn-registry.ts';
import { missingModelChoices, type HostDiscovery } from '../discovery/choices.ts';
import { projectPaths } from '../project-paths.ts';
import { directoryRunId, recordedDirectory } from '../runs/shared-hosts.ts';
import type { RunRecord } from '../runs/store.ts';
import { spawnCapacityRefusal } from '../runs/task-capacity.ts';
import {
  childSpawnGrant,
  DEFAULT_GRANTS,
  defaultSpawnKind,
  familyRecordOf,
  mayOperate,
  supervisedReceipts,
  supervisorIdOf,
} from '../runs/task-rights.ts';
import { findWorkflow } from '../workflows/load.ts';
import {
  boundSpawnWorkflow,
  resolveSpawnSteps,
  stepIdentityFields,
  type ResolvedSpawnStep,
} from '../workflows/task-spawn-helpers.ts';
import {
  plannedWorkflow,
  QUICK_TASK_WORKFLOW,
  stepKind,
  stepsIssue,
  workflowStepSchema,
  type WorkflowDef,
} from '../workflows/types.ts';
import { resolveWorkerBaseline } from '../workspaces/workspace.ts';

type ParsedCreateRunInput = z.output<typeof createRunInputSchema>;

const spawnQueues = new Map<string, Promise<unknown>>();

function serializedSpawn<T>(key: string, operation: () => Promise<T>): Promise<T> {
  const prior = spawnQueues.get(key) ?? Promise.resolve();
  const next = prior.catch(() => undefined).then(operation);
  const tracked = next.catch(() => undefined).finally(() => { if (spawnQueues.get(key) === tracked) spawnQueues.delete(key); });
  spawnQueues.set(key, tracked);
  return next;
}

function resolveWorkspaceChoice(body: ParsedCreateRunInput, actorRun: RunRecord): keyof typeof WORKSPACE_CHOICES {
  if (body.workspace === 'project' || body.worktree === false) {
    throw new DelegationPolicyError('invalid_input', 'Task actors cannot start a task in the project working tree; use workspace "owned" or "shared"');
  }
  if (body.workspace === 'owned') return 'isolated';
  if (body.workspace === 'shared') return 'shared';
  const defaultKind = defaultSpawnKind(actorRun);
  if (!defaultKind) denyTaskScope();
  return workspaceChoiceOf(defaultKind);
}

function spawnHash(body: ParsedCreateRunInput, choice: keyof typeof WORKSPACE_CHOICES): string {
  const effortPin = parseDelegationEffort(body.effort);
  const baseline = choice === 'shared' ? undefined : (body.baseline ?? 'parent-head');
  return createHash('sha256').update(JSON.stringify({
    task: body.task,
    baseline,
    ...(body.context === undefined ? {} : { context: body.context }),
    ...(body.runner === undefined ? {} : { runner: body.runner }),
    ...(body.model === undefined ? {} : { model: body.model }),
    ...(effortPin === undefined ? {} : { effort: effortPin }),
    ...(body.workflow === undefined ? {} : { workflow: body.workflow }),
    ...(body.steps === undefined ? {} : { steps: body.steps }),
    ...(body.autonomous === undefined ? {} : { autonomous: body.autonomous }),
    ...(choice === 'isolated' ? {} : { workspace: choice }),
  })).digest('hex');
}

async function resolveTaskWorkflow(root: string, body: ParsedCreateRunInput): Promise<WorkflowDef> {
  if (body.steps) {
    const issue = stepsIssue(body.steps);
    if (issue) throw new DelegationPolicyError('invalid_input', issue);
    const workflow = plannedWorkflow(body.steps.map(step => workflowStepSchema.parse(step)));
    if (!workflow.steps.some(step => stepKind(step) === 'agent')) {
      throw new DelegationPolicyError('invalid_input', 'Workflow has no agent step for a supervised task to run');
    }
    return workflow;
  }
  if (body.workflow === undefined || body.workflow === QUICK_TASK_WORKFLOW.name) return QUICK_TASK_WORKFLOW;
  const workflow = await findWorkflow(root, body.workflow);
  if (!workflow) {
    throw new DelegationPolicyError('invalid_input', `Unknown workflow "${body.workflow}"; the catalog holds the built-in quick-task and .ai/squawk/workflows/*.yaml`);
  }
  if (!workflow.steps.some(step => stepKind(step) === 'agent')) {
    throw new DelegationPolicyError('invalid_input', `Workflow "${body.workflow}" has no agent step for a supervised task to run`);
  }
  return workflow;
}

async function validateDefaultCatalogModels(
  discovery: HostDiscovery | undefined,
  body: ParsedCreateRunInput,
  resolved: Pick<ResolvedSpawnStep, 'step' | 'settings'>[],
  root: string,
): Promise<void> {
  if (!discovery) return;
  const checked = new Set<string>();
  for (const { step, settings } of resolved) {
    if (settings.accountBinding?.profileId !== 'default') continue;
    const model = (step.model ?? body.model)?.trim();
    if (!model) continue;
    const key = JSON.stringify([settings.runner, model]);
    if (checked.has(key)) continue;
    checked.add(key);
    const choices = await missingModelChoices(discovery, settings.runner, model, { effectiveModel: settings.model, modelIdentity: settings.modelIdentity, cwd: root });
    if (!choices) continue;
    const alternatives = choices.otherRunners.join(', ') || 'none';
    const available = choices.availableModels
      .map(row => `${row.id}${row.effortLevels ? ` (effort: ${row.effortLevels.join(', ') || 'none advertised'})` : ''}`)
      .join('; ');
    throw new DelegationPolicyError(
      'invalid_input',
      `Model "${model}" is not in the ${settings.runner} catalog. Available models: ${available.slice(0, 1200)}. Other runners listing "${model}": ${alternatives}. ${`Use hsq discover models --runner=${settings.runner}.`}`,
      choices,
    );
  }
}

function resolveSteps(
  project: SessionProject,
  actorId: string,
  body: ParsedCreateRunInput,
  workflow: WorkflowDef,
  discovery: HostDiscovery | undefined,
): Promise<ResolvedSpawnStep[]> {
  return resolveSpawnSteps(
    project.manager,
    actorId,
    { runner: body.runner, model: body.model, effort: body.effort },
    workflow,
    (step, settings) => validateDefaultCatalogModels(discovery, body, [{ step, settings }], project.root),
    readAgentModelSettings,
  );
}

function replayExistingSpawn(
  project: SessionProject,
  family: RunRecord,
  actorRun: RunRecord,
  requestId: string,
  requestHash: string,
): RunRecord | undefined {
  const receipt = supervisedReceipts(family, actorRun.id).find(entry => entry.requestId === requestId);
  if (!receipt) return undefined;
  if (receipt.requestHash !== requestHash) {
    throw new DelegationPolicyError('incompatible_state', 'Request ID payload conflict');
  }
  const existing = project.store.getRun(receipt.workerId);
  if (existing?.delegation?.role !== 'worker' || supervisorIdOf(existing) !== actorRun.id || !mayOperate(actorRun, existing, 'spawn')) {
    denyTaskScope();
  }
  project.store.maintenance.confirm(existing.id);
  return existing;
}

function buildSupervisedIdentity(resolvedSteps: ResolvedSpawnStep[]) {
  const first = resolvedSteps[0]!;
  return acceptedWorkerIdentitySchema.parse({
    kind: 'accepted',
    ...stepIdentityFields(first),
    steps: resolvedSteps.map(entry => ({ stepId: entry.step.id, ...stepIdentityFields(entry) })),
  });
}

async function commitSupervisedRun(args: {
  project: SessionProject;
  caller: Caller;
  actorRun: RunRecord;
  family: RunRecord;
  body: ParsedCreateRunInput;
  requestId: string;
  requestHash: string;
  catalog: WorkflowDef;
  resolvedSteps: ResolvedSpawnStep[];
  workspaces: TaskSpawnWorkspaces;
  workspace: WorkerWorkspace;
  prepared: TaskSpawnPreparedContext | undefined;
}): Promise<RunRecord> {
  const { project, caller, actorRun, family, body, requestId, requestHash, catalog, resolvedSteps, workspaces, workspace, prepared } = args;
  const first = resolvedSteps[0]!;
  const identity = buildSupervisedIdentity(resolvedSteps);
  let accepted = false;
  try {
    authorizeTaskSpawn(caller, project.store.getRun(actorRun.id), project.id, id => project.store.getRun(id), workspace.kind);
    const spawnGrant = childSpawnGrant(actorRun);
    const workflowDef = boundSpawnWorkflow(catalog, resolvedSteps);
    const context = prepared?.recipe;
    const customWorkflow = (body.workflow !== undefined && body.workflow !== QUICK_TASK_WORKFLOW.name) || body.steps !== undefined;
    project.manager.setWorkerWorkspaces(workspaces.port);
    let arrival: ReturnType<typeof beginArrival>;
    try { arrival = beginArrival(project); }
    catch (error) {
      if (error instanceof MaintenanceStateUnavailable) throw new DelegationPolicyError('incompatible_state', error.message);
      throw error;
    }
    try {
      arrival.bind(workspace.ownerRunId);
      const worker = project.store.createOwnedRun(
        {
          title: body.task.slice(0, 200),
          task: context ? workspaces.formatContextTask(body.task, context) : body.task,
          workflow: workflowDef.name,
          runner: first.settings.runner,
          model: first.settings.model,
          effort: first.settings.effort,
          agentProfile: identity.account.profileId,
          systemPrompt: first.settings.systemPrompt,
          workflowDef,
          autonomous: body.autonomous ?? actorRun.autonomous,
          steps: workflowDef.steps.map(step => ({
            id: step.id,
            name: step.name ?? step.id,
            kind: stepKind(step),
            ...(step.kind === 'plugin' ? { pluginKind: step.pluginKind } : {}),
          })),
        },
        family.id,
        requestId,
        {
          role: 'worker',
          permissions: [...DEFAULT_GRANTS.worker.operate],
          ...(spawnGrant ? { spawnGrant } : {}),
          parentRunId: family.id,
          ...(actorRun.id === family.id ? {} : { supervisorRunId: actorRun.id }),
          workspace,
          ...(context ? { context } : {}),
        },
        requestHash,
        spawnCapacityRefusal,
        {
          ...identity,
          ...(context ? { contextHash: workerContextHash(context) } : {}),
          ...(customWorkflow ? { workflowHash: workerWorkflowHash(workflowDef) } : {}),
        },
      );
      accepted = true;
      // The worker and parent receipt are already durable. The queue checks the
      // pending checkpoint before dispatch; a receipt replay must not enqueue again.
      try {
        arrival.checkpoint(worker.id, admission => {
          project.store.persistence.commitIndex(new Map([[worker.id, worker]]), undefined, { admission });
        });
      } finally { project.manager.enqueueOwnedRun(worker.id); }
      return worker;
    } finally {
      if (!accepted) arrival.reject(workspace.ownerRunId);
      arrival.release();
    }
  } finally {
    if (!accepted) await prepared?.discard();
  }
}

const FORGED_OWNERSHIP_FIELDS = ['supervisorRunId', 'parentRunId', 'delegation'] as const;

function rejectForgedOwnershipFields(rawBody: string | undefined): void {
  if (!rawBody) return;
  let parsed: unknown;
  try { parsed = JSON.parse(rawBody); } catch { return; }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return;
  for (const field of FORGED_OWNERSHIP_FIELDS) {
    if (Object.prototype.hasOwnProperty.call(parsed, field)) {
      throw new DelegationPolicyError('invalid_input', `Cannot set ${field} on task start`);
    }
  }
}

async function validateSpawnSkills(
  project: SessionProject,
  resolvedSteps: readonly ResolvedSpawnStep[],
  cwd: string,
): Promise<void> {
  for (const { step, settings } of resolvedSteps) {
    if (step.skill === undefined) continue;
    const list = await project.manager.runnerSkills({
      runner: settings.runner,
      cwd,
      accountHome: settings.accountBinding?.homePath,
    });
    if (list.source === 'unavailable') {
      throw new DelegationPolicyError(
        'unavailable_transport',
        list.reason ?? `${settings.runner} skill discovery is temporarily unavailable`,
      );
    }
    const resolved = resolveRunnerSkill(
      list.skills,
      { id: step.skill },
      { runner: settings.runner, account: settings.agentProfile, cwd },
    );
    if (resolved.error !== undefined) {
      const hasMatch = list.skills.some(skill => skill.id === step.skill);
      throw new DelegationPolicyError(
        'invalid_input',
        `${settings.runner} account "${settings.agentProfile}" skill "${step.skill}" is ${hasMatch ? 'ambiguous' : 'missing'}`,
      );
    }
  }
}

/**
 * Start a supervised task for a task actor (`POST /runs`, spec 2026-12-03-task-actors Decision 1).
 *
 * Always sets `supervisorRunId: caller.runId` and keeps the flat-family `delegation` record +
 * receipt (Decision 1 Verification (a)) so `parent_run_id` and family readers remain consistent.
 */
export async function startSupervisedTask(
  project: SessionProject,
  caller: Caller,
  body: ParsedCreateRunInput,
  discovery?: HostDiscovery,
  rawBody?: string,
): Promise<{ run: RunRecord; status: 200 | 201 }> {
  rejectForgedOwnershipFields(rawBody);
  if (body.images?.length) {
    throw new DelegationPolicyError('invalid_input', 'Task actors cannot attach images when starting a task; pass context files instead');
  }
  if (body.wakeLimit !== undefined) {
    throw new DelegationPolicyError('invalid_input', 'Only the user sets wakeLimit; a worker keeps the default wake-up limit');
  }
  let arrival: ReturnType<typeof beginArrival>;
  try { arrival = beginArrival(project); }
  catch (error) {
    if (error instanceof MaintenanceStateUnavailable) throw new DelegationPolicyError('incompatible_state', error.message);
    throw error;
  }
  try {
    return await serializedSpawn(`task-spawn:${project.id}:${caller.runId}`, async () => {
      const { actorRun, family } = spawnSource(project, caller);
      if (project.store.redaction.containsSessionSecret(JSON.stringify(body))) {
        throw new DelegationPolicyError('invalid_input', 'Credentials cannot be included in delegated input');
      }
      const choice = resolveWorkspaceChoice(body, actorRun);
      const sharedRefusal = sharedSpawnRefusal({ workspace: choice, baseline: body.baseline, context: body.context });
      if (sharedRefusal) throw new DelegationPolicyError('invalid_input', sharedRefusal);
      const requestId = body.clientRequestId ?? randomUUID();
      const requestHash = spawnHash(body, choice);
      if (body.clientRequestId !== undefined) {
        const replayed = replayExistingSpawn(project, family, actorRun, requestId, requestHash);
        if (replayed) return { run: replayed, status: 200 };
      }
      const kindId: WorkerWorkspace['kind'] = WORKSPACE_CHOICES[choice];
      authorizeTaskSpawn(caller, actorRun, project.id, id => project.store.getRun(id), kindId);
      const catalog = await resolveTaskWorkflow(project.root, body);
      const resolvedSteps = await resolveSteps(project, actorRun.id, body, catalog, discovery);
      const hostDirectory = actorRun.id === family.id ? resolvedSteps[0]!.settings.cwd : recordedDirectory(actorRun, project.root);
      const skillCwd = choice === 'shared' ? await realpath(hostDirectory).catch(() => hostDirectory) : project.root;
      await validateSpawnSkills(project, resolvedSteps, skillCwd);
      const baselineSha = await resolveWorkerBaseline(project.root, hostDirectory, body.baseline ?? 'parent-head');
      const workspaces = registeredTaskSpawnWorkspaces();
      if (!workspaces) denyTaskScope();
      const workspace = await workspaces.plan(kindId, { repoRoot: project.root, workerId: randomUUID(), baselineSha, hostRunId: directoryRunId(actorRun), hostDirectory });
      const prepared = body.context === undefined
        ? undefined
        : await workspaces.prepareContext(kindId, {
            repoRoot: project.root,
            dataDir: projectPaths(project.root).write,
            parentId: actorRun.id,
            workspace,
            parentCwd: hostDirectory,
            context: body.context,
            containsSecret: text => project.store.redaction.containsSessionSecret(text),
          });
      const run = await commitSupervisedRun({
        project, caller, actorRun, family, body, requestId, requestHash, catalog, resolvedSteps, workspaces, workspace, prepared,
      });
      return { run, status: 201 };
    });
  } finally { arrival.release(); }
}

export function spawnSource(project: Pick<SessionProject, 'id' | 'store'>, caller: Caller) {
  const actorRun = project.store.getRun(caller.runId);
  authorizeTaskSpawnReplay(caller, actorRun, project.id);
  const family = familyRecordOf(actorRun, id => project.store.getRun(id));
  if (!family) denyTaskScope();
  return { actorRun, family };
}
