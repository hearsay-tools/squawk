/**
 * The launch slot (spec 2026-11-26-launch-slot-and-bundled-jobs § 1-3,
 * spec 2026-12-03-task-supervisor § 2.3). Features and host plugins register launch parts.
 * Each agent launch resolves them once, in ascending `order`, into session env entries,
 * system-prompt parts, cross-session restrictions and cleanup callbacks. Core knows no feature names.
 */
import type { SpawnGrant, WorkerWorkspace } from '@open-mercato/cezar-contract';
import type { Home } from '../home/home.ts';
import type { RunAccess, RunEventLog, RunLookup, TaskExecutions } from '../runs/ports.ts';
import type { AgentsLoginEnv } from './agent-runner.ts';
import { productEnv, productEnvEntries } from './product-env.ts';
import { createKeyedRegistry } from './registry.ts';

/** Launch-part id that owns the core session credential env keys. */
export const CORE_SESSION_CREDENTIAL_PART_ID = 'core:session-credential';

const RESERVED_SESSION_ENV_KEYS = new Set<string>(Object.keys({
  ...productEnvEntries('DELEGATION_URL', ''),
  ...productEnvEntries('DELEGATION_TOKEN', ''),
}));

/** The cockpit a launch can reach, or undefined when no cockpit is attached. */
export type LaunchCockpitAddress = { readonly origin: string; readonly projectId: string } | undefined;

/** Per-project private session listener handle handed to launch parts. */
export interface LaunchSessionHandle {
  readonly url: string;
  issueCredential(projectId: string, runId: string, generation: string): string;
  revokeCredential(runId: string, generation?: string): void;
  registerSessionSecret(token: string): void;
}

/** Read-only snapshot of the launching run's supervision and delegation facts. */
export interface LaunchRunSnapshot {
  readonly id: string;
  readonly squawkCode?: string | undefined;
  readonly supervisorSquawkCode?: string | undefined;
  readonly supervisorRunId?: string | undefined;
  readonly runner?: string | undefined;
  readonly allowWorkers: boolean;
  readonly allowMessaging: boolean;
  readonly hasSupervisedTasks: boolean;
  readonly delegationRole?: 'root' | 'worker' | 'invalid' | undefined;
  readonly hasOpenCompletionRequests: boolean;
  readonly hasReceipts: boolean;
  readonly workspace?: WorkerWorkspace | undefined;
  readonly spawnGrant?: SpawnGrant | undefined;
  readonly maySpawn: boolean;
  readonly supervisedByFamilyRecord: boolean;
  readonly autoMergePr?: boolean | undefined;
}

/**
 * The launching project's run store, narrowed to the reads a part needs: run lookup, its own event
 * append, the write refusal and the execution's spawn scope. A part binds `runId` itself.
 */
export type LaunchRunStore = RunLookup & { readonly eventLog: Pick<RunEventLog, 'appendEvent'> } & Partial<{
  readonly claims: Pick<RunAccess, 'writeRefusal'>;
  readonly taskExecutions: Pick<TaskExecutions, 'spawnScope'>;
}>;

/** What a launch part reads. `env` holds the profile env and the entries of earlier parts. */
export interface LaunchPartContext {
  readonly runId: string;
  readonly dataDir: string;
  readonly repoRoot: string;
  readonly home: Home;
  readonly store?: LaunchRunStore | undefined;
  readonly cockpit: LaunchCockpitAddress;
  readonly env: Readonly<Record<string, string>>;
  readonly runner?: string | undefined;
  readonly projectId?: string | undefined;
  readonly session?: LaunchSessionHandle | undefined;
  readonly run?: LaunchRunSnapshot | undefined;
  readonly ensureRootDelegation?: (() => void) | undefined;
}

/** What one launch part adds to a launch. */
export interface LaunchPartContribution {
  readonly env?: Readonly<Record<string, string>> | undefined;
  readonly prompt?: string | undefined;
  readonly revoke?: (() => void) | undefined;
  /**
   * Also run `revoke` when this session's tools are revoked: at session end, on the next launch
   * and on stop. Without it `revoke` runs only on a failed or cancelled launch, project detach and
   * shutdown, as session credentials do.
   */
  readonly endsWithSession?: boolean | undefined;
  readonly restrictCrossSessionMessaging?: boolean | undefined;
}

export interface LaunchPartDefinition {
  readonly id: string;
  /** Parts run in ascending order; ties keep registration order. Default 100. */
  readonly order?: number | undefined;
  contribute(context: LaunchPartContext): LaunchPartContribution | undefined | Promise<LaunchPartContribution | undefined>;
}

/** Mutable launch cleanup owner installed before awaiting launch parts (spec 2026-12-03 P5). */
export interface LaunchCleanup {
  /** Register one part's revoke callback; invoked immediately when `revokeAll` has already run. */
  add(revoke: () => void): void;
  /** Revoke every registered callback once (idempotent). */
  readonly revokeAll: () => void;
  /** Whether `revokeAll` has already run. */
  readonly revoked: boolean;
}

/** Create a launch cleanup owner that revokes registered callbacks at most once and runs late registrations immediately. */
export function createLaunchCleanup(): LaunchCleanup {
  const revokers: Array<() => void> = [];
  let revoked = false;
  const runSafely = (revoke: () => void): void => {
    try { revoke(); } catch { /* cleanup must still revoke every remaining token */ }
  };
  const revokeAll = (): void => {
    if (revoked) return;
    revoked = true;
    for (const revoke of revokers.splice(0)) runSafely(revoke);
  };
  return {
    add(revoke: () => void): void {
      if (revoked) { runSafely(revoke); return; }
      revokers.push(revoke);
    },
    revokeAll,
    get revoked() { return revoked; },
  };
}

/** The merged result of every launch part. */
export interface ResolvedLaunchParts {
  env: Record<string, string>;
  /** The account of the Agents login that this launch uses. Absent: the host login. */
  agentsLogin?: { login: string; id: number };
  /** The part of `env` that belongs to that login. */
  agentsLoginEnv?: AgentsLoginEnv;
  prompts: string[];
  restrictCrossSessionMessaging: boolean;
  revokeAll(): void;
  /** Run the revokes of parts that end with the session. Idempotent per part. */
  revokeSession(): void;
}

export interface ResolveLaunchPartsOptions {
  warn?: ((message: string) => void) | undefined;
  cleanup?: LaunchCleanup | undefined;
  /** Replaces the registered parts. The plugin test kit passes one plugin's parts. */
  parts?: readonly LaunchPartDefinition[] | undefined;
}

export const DEFAULT_LAUNCH_PART_ORDER = 100;

const parts = createKeyedRegistry<string, LaunchPartDefinition>({
  name: 'Launch parts',
  bootHint: 'register every launch part, then call sealLaunchParts() at the runtime boot boundary (boot.ts), or import a testkit that seals it.',
});

function checkShape(part: LaunchPartDefinition): void {
  if (typeof part !== 'object' || part === null) throw new Error('Launch parts: a launch part must be an object.');
  if (typeof part.id !== 'string' || part.id.length === 0) throw new Error(`Launch parts: invalid id ${JSON.stringify(part.id)}.`);
  if (part.order !== undefined && (typeof part.order !== 'number' || !Number.isFinite(part.order))) {
    throw new Error(`Launch parts: '${part.id}' needs a finite number order.`);
  }
  if (typeof part.contribute !== 'function') throw new Error(`Launch parts: '${part.id}' needs a contribute function.`);
}

/** Throws what `registerLaunchPart` would throw, without writing. */
export function checkLaunchPartRegistration(part: LaunchPartDefinition): void {
  checkShape(part);
  parts.check(part.id, part);
}

export function registerLaunchPart(part: LaunchPartDefinition): void {
  checkShape(part);
  parts.register(part.id, part);
}

export function sealLaunchParts(): void { parts.seal(); }

/** Whether the registry is sealed. Never throws. */
export function launchPartsSealed(): boolean { return parts.isSealed(); }

function inLaunchOrder(entries: readonly LaunchPartDefinition[]): LaunchPartDefinition[] {
  // Array.prototype.sort is stable, so equal orders keep registration order.
  return [...entries].sort((a, b) => (a.order ?? DEFAULT_LAUNCH_PART_ORDER) - (b.order ?? DEFAULT_LAUNCH_PART_ORDER));
}

/** The registered parts in resolution order. Throws until sealed. */
export function registeredLaunchParts(): LaunchPartDefinition[] {
  return inLaunchOrder(parts.values());
}

const defaultWarn = (message: string): void => { console.warn(message); };

function mergeLaunchPartEnv(
  target: Record<string, string>,
  partId: string,
  incoming: Record<string, string>,
  warn: (message: string) => void,
): void {
  if (partId === CORE_SESSION_CREDENTIAL_PART_ID) {
    Object.assign(target, incoming);
    return;
  }
  for (const [key, value] of Object.entries(incoming)) {
    if (RESERVED_SESSION_ENV_KEYS.has(key)) {
      warn(`Launch part '${partId}' attempted to set reserved session credential env '${key}' and was ignored.`);
      continue;
    }
    target[key] = value;
  }
}

/**
 * Run every launch part in order. Each part sees the env of the parts before it. A part's
 * `revoke` callback registers with `cleanup` as soon as that part returns so mid-launch
 * revocation revokes tokens issued so far and immediately revokes any callback registered
 * afterward, while remaining parts still contribute env and prompt (for example when a project
 * detach revokes credentials without cancelling the run). A part that throws or rejects is
 * skipped with one warning; the launch goes on without it.
 */
export async function resolveLaunchParts(
  context: LaunchPartContext,
  options: ResolveLaunchPartsOptions = {},
): Promise<ResolvedLaunchParts> {
  const warn = options.warn ?? defaultWarn;
  const cleanup = options.cleanup ?? createLaunchCleanup();
  const ordered = options.parts ? inLaunchOrder(options.parts) : registeredLaunchParts();
  const env: Record<string, string> = {};
  const prompts: string[] = [];
  let restrictCrossSessionMessaging = false;
  const sessionRevokes: Array<() => void> = [];
  for (const part of ordered) {
    let contribution: LaunchPartContribution | undefined;
    try {
      contribution = await part.contribute({ ...context, env: Object.freeze({ ...context.env, ...env }) });
    } catch (error) {
      warn(`Launch part '${part.id}' failed and was skipped: ${error instanceof Error ? error.message : String(error)}`);
      continue;
    }
    if (typeof contribution?.revoke === 'function') {
      const revoke = once(contribution.revoke);
      cleanup.add(revoke);
      if (contribution.endsWithSession) sessionRevokes.push(revoke);
    }
    if (contribution?.env) mergeLaunchPartEnv(env, part.id, contribution.env, warn);
    if (typeof contribution?.prompt === 'string' && contribution.prompt.length > 0) prompts.push(contribution.prompt);
    if (contribution?.restrictCrossSessionMessaging) restrictCrossSessionMessaging = true;
  }
  const revokeSession = (): void => {
    for (const revoke of sessionRevokes) {
      try { revoke(); } catch { /* every remaining part still revokes */ }
    }
  };
  return { env, prompts, restrictCrossSessionMessaging, revokeAll: cleanup.revokeAll, revokeSession };
}

function once(revoke: () => void): () => void {
  let done = false;
  return () => {
    if (done) return;
    done = true;
    revoke();
  };
}

/** Build a prompt-only launch part gated on a valid run snapshot and an active session URL. */
export function sessionPromptLaunchPart(
  id: string,
  order: number,
  render: (run: LaunchRunSnapshot, runner: string | undefined, hasToken: boolean) => string,
): LaunchPartDefinition {
  return {
    id,
    order,
    contribute(context) {
      const run = context.run;
      if (!run || run.delegationRole === 'invalid') return undefined;
      if (!productEnv('DELEGATION_URL', context.env)) return undefined;
      return { prompt: render(run, context.runner ?? run.runner, Boolean(productEnv('DELEGATION_TOKEN', context.env))) };
    },
  };
}
