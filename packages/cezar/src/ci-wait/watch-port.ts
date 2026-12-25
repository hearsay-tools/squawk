import type { CiProgressRegistry } from './progress.ts';
import type { ProjectLogins } from '../core/forge-registry.ts';
import type { RunRecord } from '../runs/store.ts';
import type { CiPrIdentity, CiWait, CiWaitResult, PrWaitEntry, PrWaitUntil, PrWatchCursor, PrWatchSummary, PrWatchTrigger } from '@open-mercato/cezar-contract';

export interface StandingWatchProgressUpdate {
  headSha?: string;
  deadline?: string;
  seenCursor?: PrWatchCursor;
  blockerFingerprint?: string | null;
  blockerFirstSeenAt?: string | null;
  lastObservedAt: string;
  lastObservationSummary: PrWatchSummary;
}

export interface StandingWatchNextState {
  headSha: string;
  seenCursor?: PrWatchCursor | undefined;
  blockerFingerprint?: string | undefined;
  blockerFirstSeenAt?: string | undefined;
  lastObservedAt: string;
  lastObservationSummary?: PrWatchSummary | undefined;
  /** Terminal endings (merged, closed, wake_cap, watchExpiresAt deadline, fatal error) insert no successor. */
  terminal: boolean;
}

export interface StandingWatchOutcome {
  result: CiWaitResult;
  nextState: StandingWatchNextState;
}

/** Optional run context passed from `pr-wait-kind` into the standing PR watcher. */
export interface StandingWatchHostContext {
  worktreeDir?: string | undefined;
  onPersistProgress?: (update: StandingWatchProgressUpdate) => void;
}
/** The CI watch behind `pr` waits. The core declares this port and the forge's supervisor
 *  implements it, so the core imports no feature (ADR 0065). */
export interface CiWatchPort {
  /** Refuses with `unsupported_host` when no forge serves the URL, or its forge cannot serve `until`. */
  resolve(pr: string, signal?: AbortSignal, until?: PrWaitUntil): Promise<CiPrIdentity>;
  watch(wait: CiWait, signal: AbortSignal): Promise<CiWaitResult>;
  /** Resolve and capability-check a Standing PR Watch registration (optional on minimal test doubles). */
  resolveStanding?(pr: string, wakeOn: readonly PrWatchTrigger[], signal?: AbortSignal, existingWatchId?: string): Promise<CiPrIdentity>;
  /** Poll-only Standing PR Watch loop (never acquires a `CI_WATCHER_LIMIT` permit or spawns `gh --watch`). */
  watchStanding?(wait: PrWaitEntry, signal: AbortSignal, context?: StandingWatchHostContext): Promise<StandingWatchOutcome>;
  /** Whether the cockpit can accept another concurrent standing watch (cap = 16). */
  canRegisterStandingWatch?(watchId?: string): boolean;
  /** Release a standing watch chain's cockpit slot when the chain ends without a successor. */
  releaseStandingWatch?(watchId: string, waitId?: string): void;
  /** Filter standing watch triggers to the subset supported by the forge serving `pr`. */
  supportedStandingTriggers?(pr: string, triggers: readonly PrWatchTrigger[]): PrWatchTrigger[];
  /** The same watch with the logins of one project. The process shares the watcher's limits between projects. */
  forProject?(logins: ProjectLogins): CiWatchPort;
  close(): void;
}

/** Optional PR policies. The host owns the durable Pending Finish transition, not its eligibility. */
export interface PrLifecycle {
  createSupervisor(progress: CiProgressRegistry): CiWatchPort;
  branchPushed(repository: string, prNumbers: readonly number[]): void;
  mergeInFlight(run: Pick<RunRecord, 'waits'>): PrWaitEntry | undefined;
  requiredTriggers: readonly PrWatchTrigger[];
  upgradeTriggers(current: readonly PrWatchTrigger[] | undefined, required: readonly PrWatchTrigger[]): PrWatchTrigger[] | undefined;
  guidance: {
    timeout: string;
    waitTrigger: string;
    actionTrigger: string;
    wait: string;
    standing: string;
    checks: string;
    action: string;
    cardKind: string;
    handoffCard: string;
    handoffWait: string;
    autoMerge: string;
  };
}
