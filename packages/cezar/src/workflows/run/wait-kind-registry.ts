import type { CiWatchPort, PrLifecycle } from '../../ci-wait/watch-port.ts';
import type { ProjectLogins } from '../../core/forge-registry.ts';
import { createKeyedRegistry, registryTable } from '../../core/registry.ts';
import type { Wait, PluginWaitEntry, RequestWaitEntry, TaskWaitEntry, WaitDisplayRow } from '@open-mercato/cezar-contract/waits';
import type { z } from 'zod';
import type { BuiltInWaitKindRow } from './wait-kinds.ts';
import type { AskErrorCode, BuiltInSquawkWaitRequest, WaitErrorCode, WaitVia } from '@open-mercato/cezar-contract';
import type { RunRecord, RunStore } from '../../runs/store.ts';
import type { RunLookup } from '../../runs/ports.ts';
import type { ProcessWaitSupervisor } from '../../process-wait/supervisor.ts';
import type { ExitFileRoots } from '../../process-wait/exit-file.ts';
import type { ActiveRun } from '../active-run.ts';
import type { WaitEngine, WaitEngineHost } from './wait-engine.ts';
import type { RegistrationIdentity } from './wait-registration.ts';
import type { WaitResult } from '../waits.ts';

/** One tool request shape. In ascending order, the first descriptor sets a shared property's
 *  bounds and the last descriptor that supplies a description sets its help text. */
export interface WaitInputDescriptor {
  kind: string;
  order: number;
  inputSchema: z.ZodType;
  /** A plugin kind declares no `note`: Squawk takes it for every kind and gives it back at the wake. */
  properties: Record<string, unknown>;
  descriptions?: Record<string, string>;
  description: string;
}
/** The ports the run manager offers feature wait kinds, beside the core host. */
export interface WaitFeatureServices {
  /** The Cockpit logins of the project that waits. */
  readonly logins: ProjectLogins;
  /** The supervisor, with the project's logins. */
  ciSupervisor(): CiWatchPort;
}
/** The registry host a wait request handler reads, beside the feature services. */
export interface WaitRequestHost extends WaitFeatureServices {
  executionBlockedByRootFinish(run: RunRecord): boolean;
}
/** One armed wait. The engine owns the timer and the signal, and ends both when it disarms the wait. */
export interface WaitWatchContext {
  runId: string;
  store: RunStore;
  host: WaitEngineHost;
  /** The wait as last armed or observed. */
  wait: Wait;
  signal: AbortSignal;
  resolve(result?: WaitResult, observed?: TaskWaitEntry | RequestWaitEntry, successor?: Wait): void;
  refresh(previous: Wait, next: Wait, opts?: { restart?: boolean }): boolean;
  disposed(): boolean;
  /** Whether the wait's timer is armed. */
  deadlineArmed(): boolean;
  /** Arm the wait's timer for `delay` ms; it replaces an armed one. */
  armTimer(delay: number, due: () => void): void;
  /** Arm the wait's deadline unless its timer is armed. At the deadline, or at once when it is
   *  overdue, a run that can proceed calls `due` (default: resolve with no result). */
  armDeadline(due?: () => void): void;
  processes: Pick<ProcessWaitSupervisor, 'watch'>;
  exitFileRoots(): ExitFileRoots;
  worktreeDir(): string | undefined;
}
export interface WaitRegistrationContext {
  runId: string;
  turnId: string;
  via: string;
  now: number;
  signal?: AbortSignal | undefined;
}
/** What a built-in request handler reaches of the registry, for registrations outside `squawk_wait`. */
export interface WaitRegistryPort {
  readonly store: RunStore;
  readonly engine: Pick<WaitEngine, 'hasRoom' | 'open' | 'refresh' | 'cancel'>;
  disposed(): boolean;
  active(id: string): ActiveRun | undefined;
  reconcileWorkerWaits(family?: string): void;
}
/** A built-in `squawk_wait` request that passed the shared registration gate. */
export interface WaitRequestContext {
  runId: string;
  run: RunRecord;
  state: ActiveRun;
  via: WaitVia;
  generation: string;
  registration: RegistrationIdentity | undefined;
  store: RunStore;
  host: WaitRequestHost;
  port: WaitRegistryPort;
  turnId(): string;
  refuse(code: WaitErrorCode | AskErrorCode): never;
  assertCanRegister(): unknown;
  hasRoom(run: Pick<RunRecord, 'waits'>): boolean;
  repeat(wait: Wait, timeoutSeconds: number | undefined): Wait;
  /** The open wait this request repeats in `turnId`; otherwise a full list refuses it. */
  repeatOrRefuseFull(turnId: string): Wait | undefined;
  /** Commit, arm and park on the wait, with the request's receipt. */
  open(wait: Wait): Wait;
  /** Update an open wait in place (upsert), re-arming its watch and recording any receipt. */
  refresh<W extends Wait>(previous: W, next: W): W;
  /** One registration per key at a time: a second caller joins the first and repeats its wait. */
  inFlight(key: string, timeoutSeconds: number, start: (signal: AbortSignal) => Promise<Wait>): Promise<Wait>;
}
/** Why the wait engine disarmed an armed watch: final abandonment releases cockpit slots even if stored waits remain open. */
export type WaitDisarmReason = 'resolved' | 'refreshed' | 'cancelled' | 'disposed';

/** Hooks use core wait values, so feature adapters need no private engine entry point. */
export interface WaitLifecycle {
  /** Start what resolves the wait. Built-in kinds run it at every arm and keep it idempotent;
   *  a plugin kind's runs once per watch. */
  arm?(context: WaitWatchContext): void;
  disarm?(context: WaitWatchContext, reason?: WaitDisarmReason): void;
  dispose?(): void;
  /** Replaces `arm` when the wait opens unsettled. */
  open?(context: WaitWatchContext): void;
  postOpen?(context: WaitWatchContext): void;
  openedEntry?(wait: Wait, waits: readonly Wait[]): Wait;
  /** Re-observe the wait's target now. True when the wait is no longer open. */
  reconcile?(context: WaitWatchContext): boolean;
  /** Arm again after a resolution whose checkpoint failed. */
  rearm?(context: WaitWatchContext, delay: number): void;
  /** Park only while the store still lists the wait: its open hook can settle it. */
  parkOnlyWhileListed?: boolean;
}
/** Read-time context passed to a wait kind's `describe` projector (hearsay-tools/squawk#5421). */
export interface WaitDisplayContext {
  readonly run: RunRecord;
  readonly settled: boolean;
  readonly owed: boolean;
  readonly store?: RunLookup | undefined;
  readonly clip: (text: string, max?: number) => string;
  readonly owedLabel: (prefix: string) => string;
  readonly titleOf: (run: Pick<RunRecord, 'title' | 'titleSummary' | 'titleOrigin'>) => string;
}
/** What a row action reads. `row` is the row as `describe` projects it now. */
export interface WaitRowActionContext {
  readonly runId: string;
  readonly run: RunRecord;
  readonly row: WaitDisplayRow;
  /** Ends this wait on the operator's order, without a wake for the agent. A wait that belongs to
   *  a chain ends with its chain. A wait with no operator withdrawal refuses with `action_not_available`. */
  readonly withdraw: () => WaitRowActionResult;
}
export type WaitRowActionResult =
  | { ok: true }
  | { ok: false; status: 404 | 409 | 500; code: string; error: string };
type Policy = Omit<BuiltInWaitKindRow<Wait['kind']>, 'entry' | 'registration' | 'chargesWake' | 'answerKind' | 'requestKinds'>;
export type WaitKindRegistration = Policy & {
  kind: string;
  isPlugin?: boolean;
  requestKinds: readonly string[];
  inputs?: readonly WaitInputDescriptor[];
  lifecycle?: WaitLifecycle;
  prLifecycle?: PrLifecycle;
  entry?: unknown;
  registration: string;
  chargesWake: boolean | ((wait: Wait) => boolean);
  answerKind: (wait: Wait) => string | undefined;
  /** Plugin validation runs before its handler. The engine validates the returned durable entry. */
  duplicatePlugin?: (wait: PluginWaitEntry, request: Record<string, unknown>, turnId: string) => boolean;
  canonicalizePlugin?: (request: Record<string, unknown>) => void;
  inputSchema?: z.ZodType<Record<string, unknown> & { kind: string; operation_id?: string | undefined }>;
  register?: (request: Record<string, unknown> & { kind: string }, context: WaitRegistrationContext) => PluginWaitEntry | Promise<PluginWaitEntry>;
  /** A built-in row's `squawk_wait` handler, after the shared gate. */
  registerRequest?: (request: BuiltInSquawkWaitRequest, context: WaitRequestContext) => Wait | Promise<Wait>;
  /** Whether an open wait of this kind is waiting on `taskId`, for supervisor park/hold notices. */
  awaitsTask?: (wait: Wait, taskId: string, store: RunLookup) => boolean;
  /** Read-time projection of this wait into display rows for the cockpit Overview card. */
  describe?: (wait: Wait, context: WaitDisplayContext) => WaitDisplayRow[];
  /** Whether a resolved wait of this kind shows as an owed result while waiting for delivery.
   *  Defaults to `true` for plugin wait kinds and `false` for built-in kinds. */
  displayOwesResult?: boolean;
  /** Shows the newest settled wait of this kind under "Last result" when none is open. `order` sorts kinds
   *  there; `clearedByError` hides it while a wait error is retained, and an open wait of this kind hides that error. */
  displayLastSettled?: { order: number; clearedByError?: boolean };
};
export type WaitKindRow = WaitKindRegistration;
const registry = createKeyedRegistry<string, WaitKindRow>({
  name: 'wait-kind registry',
  bootHint: 'Register core and feature wait kinds, then call sealWaitKinds() at the runtime boot boundary.',
});
const requestOwners = new Map<string, WaitKindRow>();
const builtInNames = new Set(['human', 'timer', 'process', 'pr', 'task', 'request', 'worker', 'peer', 'subagent', 'plugin']);
/** Throws what `registerWaitKind` would throw for this row, without registering it. */
export function checkWaitKindRegistration(row: WaitKindRegistration): void {
  if (!row.kind || row.kind.length > 64 || row.kind === 'plugin' || (row.isPlugin && builtInNames.has(row.kind))) {
    throw new Error(`wait-kind registry: reserved or invalid kind '${row.kind}'.`);
  }
  if (row.isPlugin && row.inputs?.some(input => 'note' in input.properties)) {
    throw new Error(`wait-kind registry: kind '${row.kind}' declares 'note', a field Squawk takes for every kind.`);
  }
  for (const kind of row.requestKinds) {
    const owner = registryTable(requestOwners).get(kind);
    if (owner && owner !== row) throw new Error(`wait-kind registry: conflicting request kind '${kind}'.`);
  }
  registry.check(row.kind, row);
}
export function registerWaitKind(row: WaitKindRegistration): void {
  checkWaitKindRegistration(row);
  registry.register(row.kind, row);
  for (const kind of row.requestKinds) registryTable(requestOwners).set(kind, row);
}
export const sealWaitKinds = registry.seal;
export const waitKindsSealed = registry.isSealed;
export const registeredWaitKinds = registry.values;
export const waitKindRow = registry.get;

/** Whether wait kinds are sealed and `kind` is registered. Never throws. */
export function hasRegisteredWaitKind(kind: string): boolean {
  return registry.isSealed() && registry.get(kind) !== undefined;
}

export function prLifecycle(): PrLifecycle | undefined {
  return registry.isSealed() ? registry.get('pr')?.prLifecycle : undefined;
}

/** Registered `squawk_wait` input descriptors in display order, or `[]` before boot seals. */
export function advertisedWaitInputs(): WaitInputDescriptor[] {
  if (!registry.isSealed()) return [];
  return registry.values().flatMap(row => row.inputs ?? []).sort((a, b) => a.order - b.order);
}

export function waitKindForWait(wait: Wait): WaitKindRow | undefined {
  return waitKindRow(wait.kind === 'plugin' ? wait.pluginKind : wait.kind);
}

