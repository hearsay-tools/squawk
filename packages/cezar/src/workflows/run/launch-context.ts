import { leadingSlashSkillName } from './prompts.ts';
import { productEnvEntries } from '../../core/product-env.ts';
import { atStepOpen, atContinue, atTaskHead } from './launch-read-resolver.ts';
import { handoffPath, refreshHandoffRecords } from '../../handoff.ts';
import { agentTmpEnv } from '../../runs/agent-tmpdir.ts';
import type { WorkerStepIdentity } from '../../core/execution-identity.ts';
import {
  resolveLaunchParts,
  type LaunchCleanup,
  type LaunchCockpitAddress,
  type LaunchRunSnapshot,
  type LaunchSessionHandle,
  type ResolvedLaunchParts,
} from '../../core/launch-registry.ts';
import { messagingAllowed, workersAllowed } from '@open-mercato/cezar-contract/task-options';
import { maySpawn, supervisedByFamilyRecord, supervisorIdOf } from '../../runs/task-rights.ts';
import { supervisedRunsOf } from '../../runs/supervised.ts';
import { hasPendingCompletionObligations } from '../../core/completion-obligation-registry.ts';
import type { RunStore } from '../../runs/store.ts';
import { buildSessionContext, formatSessionContextReport, type SessionContext } from '../../session-context.ts';
import type { ActiveRun } from '../active-run.ts';
import type { RunModuleContext } from './types.ts';

type LaunchContext = Pick<RunModuleContext, 'store' | 'repoRoot' | 'dataDir' | 'home'>;
type CockpitAddress = { origin: string; projectId: string } | undefined;

/** Per-project private session listener handle attached to a RunManager. */
export interface LaunchSessionAttachment {
  readonly projectId: string;
  readonly session: LaunchSessionHandle;
  ensureRootDelegation?(runId: string): void;
}

export interface LaunchSettingsHost {
  active: ReadonlyMap<string, ActiveRun>;
  setCockpit(address: CockpitAddress): void;
  launchSession(): LaunchSessionAttachment | undefined;
  setLaunchSession(attachment: LaunchSessionAttachment | undefined): void;
  historyDeletionPending(runId: string): boolean;
}

export interface LaunchContextHost {
  agentEnv(runId: string): Record<string, string>;
  workerStep(runId: string, stepId: string | undefined): WorkerStepIdentity | undefined;
}

/** Env for the rolling handoff, the task and the cockpit. Launch parts add their own env.
 *
 *  `TMPDIR`/`TEMP`/`TMP` (#785) point at this run's own scratch directory
 *  instead of the machine-wide one every agent used to share. Created and
 *  write-probed here, on the last common path before a spawn, so an unusable
 *  temp directory throws `AgentTempDirError` at the caller rather than
 *  turning into empty command output inside a running agent. */
export function agentEnv({ dataDir }: LaunchContext, cockpit: CockpitAddress, runId: string): Record<string, string> {
  return {
    ...productEnvEntries('HANDOFF_FILE', handoffPath(dataDir, runId)),
    ...productEnvEntries('TASK_ID', runId),
    ...agentTmpEnv(dataDir, runId),
    ...(cockpit ? { ...productEnvEntries('COCKPIT_URL', cockpit.origin), ...productEnvEntries('PROJECT_ID', cockpit.projectId) } : {}),
  };
}

export function agentEnvForStep(...args: Parameters<typeof atStepOpen.agentEnvForStep>): ReturnType<typeof atStepOpen.agentEnvForStep> {
  const reads = args[4]?.phase === 'continue' ? atContinue : atStepOpen;
  return reads.agentEnvForStep(...args);
}

/** Session prompt guidance appended when `autoMergePr: true` is enabled on the task
 *  (spec `.ai/specs/2026-12-09-standing-pr-watch.md` §8, hearsay-tools/squawk#5190). */
export const AUTO_MERGE_PR_GUIDANCE = [
  '## Auto-merge PR',
  'Auto-merge is enabled for this task. After you open a pull request, supervise it with a standing PR watch (`squawk_wait` with `kind: "pr"` and `watch: { wake_on: [...] }`) until checks pass, review feedback is addressed, and merge is in flight (merge queue or GitHub auto-merge), or until the PR is ready for Squawk to merge.',
  'While a standing PR watch has merge in flight (`isInMergeQueue` or `autoMergeEnabled`), calling `squawk_done` parks the task in Pending Finish and completes it automatically when the PR merges. If the PR is blocked or closed before merging, Squawk wakes you to fix it.',
].join('\n');

/** Read-only snapshot of the launching run's supervision and delegation facts for launch parts. */
export function launchRunSnapshot(store: RunStore, runId: string): LaunchRunSnapshot | undefined {
  const run = store.getRun(runId);
  if (!run) return undefined;
  const supervisorRunId = supervisorIdOf(run);
  const recordedRunner = atTaskHead.recordedRunner(run);
  const autoMergePr = atTaskHead.autoMergePr(run);
  return Object.freeze({
    id: run.id,
    ...(supervisorRunId === undefined ? {} : { supervisorRunId }),
    ...(recordedRunner === undefined ? {} : { runner: recordedRunner }),
    allowWorkers: workersAllowed(run),
    allowMessaging: messagingAllowed(run),
    hasSupervisedTasks: supervisedRunsOf(store, run.id).length > 0,
    ...(run.delegation === undefined ? {} : { delegationRole: run.delegation.role }),
    hasOpenCompletionRequests: hasPendingCompletionObligations(store, run),
    hasReceipts: run.delegation?.role === 'root' && run.delegation.receipts.length > 0,
    ...(run.delegation?.role === 'worker' ? { workspace: run.delegation.workspace } : {}),
    maySpawn: maySpawn(run),
    supervisedByFamilyRecord: supervisedByFamilyRecord(run),
    ...(autoMergePr ? { autoMergePr: true } : {}),
  });
}

/** The registered launch parts for one launch: their env, system-prompt parts, cross-session
 *  restriction and cleanup revokers, read when a session starts. `env` is the step's profile env,
 *  which each part can read. */
export async function launchParts(
  { store, repoRoot, dataDir, home }: LaunchContext,
  host: Pick<LaunchSettingsHost, 'launchSession' | 'historyDeletionPending'>,
  cockpit: CockpitAddress,
  runId: string,
  env: Readonly<Record<string, string>>,
  runner?: string,
  cleanup?: LaunchCleanup,
): Promise<ResolvedLaunchParts> {
  const address: LaunchCockpitAddress = cockpit ? { origin: cockpit.origin, projectId: cockpit.projectId } : undefined;
  const attachment = host.historyDeletionPending(runId) ? undefined : host.launchSession();
  const projectId = attachment?.projectId ?? address?.projectId;
  const run = launchRunSnapshot(store, runId);
  const ensureRootDelegation = attachment?.ensureRootDelegation
    ? () => attachment.ensureRootDelegation?.(runId)
    : undefined;
  const resolved = await resolveLaunchParts({
    runId,
    dataDir,
    repoRoot,
    home,
    cockpit: address,
    env,
    ...(runner === undefined ? {} : { runner }),
    ...(projectId === undefined ? {} : { projectId }),
    ...(attachment ? { session: attachment.session } : {}),
    ...(run ? { run } : {}),
    ...(ensureRootDelegation ? { ensureRootDelegation } : {}),
  }, cleanup ? { cleanup } : {});
  if (!run?.autoMergePr) return resolved;
  return { ...resolved, prompts: [...resolved.prompts, AUTO_MERGE_PR_GUIDANCE] };
}

/**
 * One launch's session-start context (hearsay-tools/cezarion#1584): the run's own handoff,
 * then the project's `context.yaml` rules for this recipient, read now and rendered once.
 * Every launch reports its outcome as one lifecycle line. Both launch sites — a fresh step
 * and `runContinuation` — come here; a live message never does. The prefix goes into the
 * opening message only, never the system prompt a worker inherits (#778).
 */
export function sessionContextFor(
  { store, repoRoot, dataDir }: LaunchContext,
  runId: string,
  state: ActiveRun,
  stepId: string,
  openingPrompt: string,
  options?: { recordEvent?: boolean },
): SessionContext {
  const run = store.getRun(runId);
  const role = run?.delegation?.role === 'worker' ? 'worker' : 'parent';
  const handoff = handoffPath(dataDir, runId);
  refreshHandoffRecords(store, dataDir, runId);
  // A structured skill has already consumed its slash text. Unconverted native commands
  // still need character zero, so they keep the handoff read instruction instead of a prefix.
  const context: SessionContext = leadingSlashSkillName(openingPrompt)
    ? { prefix: '', handoffInjected: false, reports: [{ id: 'session-context', status: 'skipped', sources: [], reason: 'the opening message is a slash command, which must stay at its start' }] }
    : buildSessionContext({
      projectRoot: repoRoot,
      cwd: state.liveSession.cwd,
      role,
      handoffPath: handoff,
      variables: {
        ...(run ? atStepOpen.contextVariables(run) : {}),
        'run.id': runId,
        role,
        'step.id': stepId,
        'project.root': repoRoot,
        'worktree.root': state.liveSession.cwd,
        'handoff.path': handoff,
      },
    });
  if (options?.recordEvent !== false) {
    store.eventLog.appendEvent(runId, { type: 'lifecycle', message: formatSessionContextReport(context.reports) });
  }
  return context;
}

/** The pinned identity one agent step of an owned worker runs under; undefined for ordinary and internal runs. */
export const workerStep = atStepOpen.workerStep;

export function setCockpitAddress(host: LaunchSettingsHost, address: CockpitAddress): void {
  host.setCockpit(address ? { ...address } : undefined);
}

export function cockpitAddress(cockpit: CockpitAddress): CockpitAddress {
  return cockpit ? { ...cockpit } : undefined;
}

export function setLaunchSession(host: LaunchSettingsHost, attachment: LaunchSessionAttachment): () => void {
  host.setLaunchSession(attachment);
  return () => {
    if (host.launchSession() === attachment) host.setLaunchSession(undefined);
    for (const state of host.active.values()) { state.liveSession.revokeLaunch?.(); state.liveSession.clearLaunchRevoker(); }
  };
}
