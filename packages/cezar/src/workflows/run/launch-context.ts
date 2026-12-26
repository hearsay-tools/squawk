import { ScratchActivity } from '../../runs/agent-activity.ts';
import { prLifecycle, waitKindsSealed } from './wait-kind-registry.ts';
import { WAIT_KINDS } from './wait-kinds.ts';
import { leadingSlashSkillName } from './prompts.ts';
import { productEnvEntries } from '../../core/product-env.ts';
import { githubLoginAuthor, resolveGithubAgentsLogin, type GithubAgentsLogin } from '../../core/github-login-runtime.ts';
import { DEFAULT_RUNNER_ID } from '../../core/runner-ids.ts';
import { atStepOpen, atContinue, atTaskHead } from './launch-read-resolver.ts';
import { keepRetiredHandoff, provisionTaskNotes } from '../../task-notes.ts';
import { agentTmpEnv } from '../../runs/agent-tmpdir.ts';
import {
  resolveLaunchParts,
  type LaunchCleanup,
  type LaunchCockpitAddress,
  type LaunchRunSnapshot,
  type LaunchSessionHandle,
  type ResolvedLaunchParts,
} from '../../core/launch-registry.ts';
import { messagingAllowed, workersAllowed } from '@open-mercato/cezar-contract/task-options';
import { effectiveRootSpawnGrant } from '../../core/task-grants-config.ts';
import { grantsOf, hasWorkers, maySpawn, supervisedByFamilyRecord, supervisorIdOf } from '../../runs/task-rights.ts';
import { supervisedRunsOf } from '../../runs/supervised.ts';
import { hasPendingCompletionObligations } from '../../core/completion-obligation-registry.ts';
import type { RunRecord, RunStore } from '../../runs/store.ts';
import { buildSessionContext, formatSessionContextReport, type SessionContext } from '../../session-context.ts';
import type { ActiveRun } from '../active-run.ts';
import { isSquawkHumanWait } from '../waits.ts';
import { openCardBarrierWait } from './card-barrier.ts';
import { historyDeletionPending } from './run-guards.ts';
import type { RunModuleContext } from './types.ts';

type LaunchContext = Pick<RunModuleContext, 'store' | 'repoRoot' | 'dataDir' | 'home'>;
export type CockpitAddress = { origin: string; projectId: string } | undefined;

/** Per-project private session listener handle attached to a RunManager. */
export interface LaunchSessionAttachment {
  readonly projectId: string;
  readonly session: LaunchSessionHandle;
  ensureRootDelegation?(runId: string): void;
}

/** Owns the manager's cockpit address and private launch-session attachment. */
export class LaunchSettings {
  #cockpit: CockpitAddress;
  #launchSession: LaunchSessionAttachment | undefined;

  constructor(private readonly active: ReadonlyMap<string, ActiveRun>) {}

  get cockpit(): CockpitAddress {
    return this.#cockpit;
  }

  get launchSession(): LaunchSessionAttachment | undefined {
    return this.#launchSession;
  }

  setCockpitAddress(address: CockpitAddress): void {
    this.#cockpit = address ? { ...address } : undefined;
  }

  cockpitAddress(): CockpitAddress {
    return this.#cockpit ? { ...this.#cockpit } : undefined;
  }

  setLaunchSession(attachment: LaunchSessionAttachment): () => void {
    this.#launchSession = attachment;
    return () => {
      if (this.#launchSession === attachment) this.#launchSession = undefined;
      for (const state of this.active.values()) {
        state.liveSession.revokeLaunch?.();
        state.liveSession.clearLaunchRevoker();
      }
    };
  }

  clearLaunchSession(): void {
    this.#launchSession = undefined;
  }
}

/** Env for the notes folder, the task and the cockpit. Launch parts add their own env.
 *
 *  `TMPDIR`/`TEMP`/`TMP` (#785) point at this run's own scratch directory
 *  instead of the machine-wide one every agent used to share. Created and
 *  write-probed here, on the last common path before a spawn, so an unusable
 *  temp directory throws `AgentTempDirError` at the caller rather than
 *  turning into empty command output inside a running agent.
 *
 *  A notes folder that cannot be written leaves `HSQ_TASK_DIR` out. */
export function agentEnv({ store, dataDir }: LaunchContext, cockpit: CockpitAddress, runId: string): Record<string, string> {
  const notes = provisionTaskNotes(dataDir, runId);
  const run = notes === undefined ? undefined : store.getRun(runId);
  // Before the brief lists the folder, and only until the run was told where its old notes are.
  if (notes !== undefined && run && run.handoffRetiredNoticeAt === undefined) keepRetiredHandoff(dataDir, run, notes);
  return {
    ...(notes === undefined ? {} : productEnvEntries('TASK_DIR', notes)),
    ...productEnvEntries('TASK_ID', runId),
    ...agentTmpEnv(dataDir, runId, process.env, ScratchActivity.current(store.taskExecutions, runId)),
    ...(cockpit ? { ...productEnvEntries('COCKPIT_URL', cockpit.origin), ...productEnvEntries('PROJECT_ID', cockpit.projectId) } : {}),
  };
}

export function agentEnvForStep(
  context: LaunchContext,
  cockpitOrBaseEnv: CockpitAddress | ((runId: string) => Record<string, string>),
  runId: string,
  backend: string,
  options: { recordedProfileId?: string | undefined; stepId?: string | undefined; phase?: 'step-open' | 'continue' } = {},
): ReturnType<typeof atStepOpen.agentEnvForStep> {
  const baseEnv = typeof cockpitOrBaseEnv === 'function'
    ? cockpitOrBaseEnv
    : (id: string) => agentEnv(context, cockpitOrBaseEnv, id);
  const reads = options.phase === 'continue' ? atContinue : atStepOpen;
  return reads.agentEnvForStep(context, baseEnv, runId, backend, options);
}

/** Read-only snapshot of the launching run's supervision and delegation facts for launch parts. */
export function launchRunSnapshot(
  store: RunStore, runId: string, repoRoot?: string, hasOpenRequests = hasPendingCompletionObligations,
): LaunchRunSnapshot | undefined {
  const run = store.getRun(runId);
  if (!run) return undefined;
  const supervisorRunId = supervisorIdOf(run);
  const recordedRunner = atTaskHead.recordedRunner(run);
  const autoMergePr = atTaskHead.autoMergePr(run);
  const spawnGrant = run.delegation !== undefined
    ? grantsOf(run).spawn
    : effectiveRootSpawnGrant(repoRoot, atTaskHead.workflowSpawnGrant(run));
  const canSpawn = run.delegation !== undefined
    ? maySpawn(run)
    : Boolean(spawnGrant && spawnGrant.kinds.length > 0 && spawnGrant.live > 0);
  return Object.freeze({
    id: run.id,
    ...(run.squawkCode ? { squawkCode: run.squawkCode } : {}),
    ...(supervisorRunId === undefined ? {} : { supervisorRunId, supervisorSquawkCode: store.getRun(supervisorRunId)?.squawkCode }),
    ...(recordedRunner === undefined ? {} : { runner: recordedRunner }),
    allowWorkers: workersAllowed(run),
    allowMessaging: messagingAllowed(run),
    hasSupervisedTasks: supervisedRunsOf(store, run.id).length > 0,
    ...(run.delegation === undefined ? {} : { delegationRole: run.delegation.role }),
    hasOpenCompletionRequests: hasOpenRequests(store, run),
    hasReceipts: hasWorkers(run),
    ...(run.delegation?.role === 'worker' ? { workspace: run.delegation.workspace } : {}),
    ...(spawnGrant === undefined ? {} : { spawnGrant }),
    maySpawn: canSpawn,
    supervisedByFamilyRecord: supervisedByFamilyRecord(run),
    ...(autoMergePr ? { autoMergePr: true } : {}),
  });
}

function oneLineHeader(value: string): string {
  return value.replace(/[\r\n\u2028\u2029]+/g, ' ').trim();
}

function questionHeadersFromList(questions: unknown): string[] {
  if (!Array.isArray(questions)) return [];
  const headers: string[] = [];
  for (const item of questions) {
    if (!item || typeof item !== 'object' || !('header' in item)) continue;
    const raw = (item as { header?: unknown }).header;
    if (typeof raw !== 'string') continue;
    const cleaned = oneLineHeader(raw);
    if (cleaned) headers.push(cleaned);
  }
  return headers;
}

/**
 * Summary of open human asks/waits still active on `run`, so a resumed or MCP-reconnected
 * session knows its question card survived and does not post duplicate cards
 * (hearsay-tools/squawk#5765). Excludes `submitting` cards whose answer is in flight and
 * Squawk's own `no-wait`/`budget`/`completion` human waits.
 */
export function openHumanWaitsNotice(run: Pick<RunRecord, 'cards' | 'waits'> | undefined): string | undefined {
  if (!run) return undefined;
  const barrierId = waitKindsSealed() ? openCardBarrierWait(run)?.id : undefined;
  const lines: string[] = [];
  for (const card of run.cards ?? []) {
    if (card.kind !== 'question' || !card.blocking || card.phase !== 'open') continue;
    const headers = questionHeadersFromList(card.payload?.questions);
    const label = headers.length ? headers.join(', ') : oneLineHeader(card.title);
    const waitId = card.waitId ?? barrierId;
    lines.push(`- card ${card.id}${waitId ? ` (wait ${waitId})` : ''}: ${label}`);
  }
  const humanWaits = waitKindsSealed() ? WAIT_KINDS.human.selectOpen(run.waits ?? []) : [];
  for (const wait of humanWaits) {
    if (isSquawkHumanWait(wait)) continue;
    const headers = questionHeadersFromList(wait.questions);
    lines.push(`- wait ${wait.id}${headers.length ? `: ${headers.join(', ')}` : ''}`);
  }
  if (!lines.length) return undefined;
  return `Open human waits/asks at reconnect/resume time (point-in-time snapshot; follow any newer answer or status in this conversation, and do not re-post duplicate question cards):\n${lines.join('\n')}\nIf still unanswered, wait for the user's answer, or withdraw a question card with squawk_action clear or squawk_cancel_wait if it is no longer needed.`;
}

/** The checked Agents login. The token of a GitHub App stays valid until `cleanup` runs, and the task tells when that fails. */
async function launchAgentsLogin({ store, repoRoot, dataDir, home }: LaunchContext, runId: string, cleanup: LaunchCleanup | undefined): Promise<GithubAgentsLogin | undefined> {
  const login = await resolveGithubAgentsLogin(repoRoot, dataDir, home);
  if (cleanup && login?.keepValid) {
    cleanup.add(login.keepValid(({ message, warning }) => {
      store.eventLog.appendEvent(runId, { type: 'note', ...(warning ? { tone: 'danger' as const } : {}), message });
    }));
  }
  return login;
}

/** The login last, so that no part can put the host login back. */
function withAgentsLogin(resolved: ResolvedLaunchParts, { identity, overlay }: GithubAgentsLogin, env: Readonly<Record<string, string>>, runner: string): ResolvedLaunchParts {
  const login = overlay({ ...env, ...resolved.env }, runner);
  // A key with a hyphen removes a variable.
  const variables = Object.keys(login).filter(name => !name.startsWith('-'));
  return { ...resolved, env: { ...resolved.env, ...login }, agentsLogin: identity, agentsLoginEnv: { login: identity.login, variables, author: githubLoginAuthor(identity) } };
}

/** The registered launch parts for one launch: their env, system-prompt parts, cross-session
 *  restriction and cleanup revokers, read when a session starts. `env` is the step's profile env,
 *  which each part can read. */
export async function launchParts(
  { store, repoRoot, dataDir, home }: LaunchContext,
  settings: { readonly cockpit?: CockpitAddress; readonly launchSession?: LaunchSessionAttachment | undefined },
  runId: string,
  env: Readonly<Record<string, string>>,
  runner?: string,
  cleanup?: LaunchCleanup,
): Promise<ResolvedLaunchParts> {
  const cockpit = settings.cockpit;
  const address: LaunchCockpitAddress = cockpit ? { origin: cockpit.origin, projectId: cockpit.projectId } : undefined;
  const attachment = historyDeletionPending(store, runId) ? undefined : settings.launchSession;
  const projectId = attachment?.projectId ?? address?.projectId;
  const run = launchRunSnapshot(store, runId, repoRoot);
  const ensureRootDelegation = attachment?.ensureRootDelegation
    ? () => attachment.ensureRootDelegation?.(runId)
    : undefined;
  // Before the parts: a launch part that throws is skipped, and a login that fails must stop the launch.
  const agentsLogin = await launchAgentsLogin({ store, repoRoot, dataDir, home }, runId, cleanup);
  const resolved = await resolveLaunchParts({
    runId,
    dataDir,
    repoRoot,
    home,
    store,
    cockpit: address,
    env,
    ...(runner === undefined ? {} : { runner }),
    ...(projectId === undefined ? {} : { projectId }),
    ...(attachment ? { session: attachment.session } : {}),
    ...(run ? { run } : {}),
    ...(ensureRootDelegation ? { ensureRootDelegation } : {}),
  }, cleanup ? { cleanup } : {});
  const withLogin = agentsLogin ? withAgentsLogin(resolved, agentsLogin, env, runner ?? DEFAULT_RUNNER_ID) : resolved;
  const guidance = run?.autoMergePr && prLifecycle()?.guidance.autoMerge;
  if (!guidance) return withLogin;
  return { ...withLogin, prompts: [...withLogin.prompts, guidance] };
}

/**
 * One launch's session-start context (hearsay-tools/cezarion#1584): the task's brief, then
 * the project's `context.yaml` rules for this recipient, read now and rendered once.
 * Every launch reports its outcome as one lifecycle line. Both launch sites — a fresh step
 * and `runContinuation` — come here; a live message never does. The prefix goes into the
 * opening message only, never the system prompt a worker inherits (#778).
 */
export function sessionContextFor(
  { store, repoRoot }: LaunchContext,
  runId: string,
  state: ActiveRun,
  stepId: string,
  openingPrompt: string,
  options?: { recordEvent?: boolean; brief?: string | undefined },
): SessionContext {
  const run = store.getRun(runId);
  const role = run?.delegation?.role === 'worker' ? 'worker' : 'parent';
  // A structured skill has already consumed its slash text. Unconverted native commands
  // still need character zero, so they get no prefix.
  const context: SessionContext = leadingSlashSkillName(openingPrompt)
    ? { prefix: '', reports: [{ id: 'session-context', status: 'skipped', sources: [], reason: 'the opening message is a slash command, which must stay at its start' }] }
    : buildSessionContext({
      projectRoot: repoRoot,
      cwd: state.liveSession.cwd,
      role,
      brief: options?.brief,
      variables: {
        ...(run ? atStepOpen.contextVariables(run) : {}),
        'run.id': runId,
        role,
        'step.id': stepId,
        'project.root': repoRoot,
        'worktree.root': state.liveSession.cwd,
      },
    });
  if (options?.recordEvent !== false) {
    store.eventLog.appendEvent(runId, { type: 'lifecycle', message: formatSessionContextReport(context.reports) });
  }
  return context;
}

/** The pinned identity one agent step of an owned worker runs under; undefined for ordinary and internal runs. */
export const workerStep = atStepOpen.workerStep;
