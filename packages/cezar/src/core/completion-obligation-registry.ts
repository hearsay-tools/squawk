/**
 * Process-wide completion obligation registry (spec 2026-12-03-task-supervisor § 4.3).
 * Features and host plugins register obligations that may block `squawk_done` (and optionally
 * bypass on human Finish, contribute no-wait nudges, or report active obligation monitoring).
 * Register first, seal at the runtime boot boundary (`boot.ts`), then read.
 */
import type { DoneErrorCode } from '@open-mercato/cezar-contract';
import type { RunRecord, RunStore } from '../runs/store.ts';
import type { ProjectLogins } from './forge-registry.ts';
import { createKeyedRegistry } from './registry.ts';

export interface CompletionObligationContext {
  readonly runId: string;
  readonly run: RunRecord;
  readonly store: RunStore;
  readonly humanFinish: boolean;
  readonly incomingRefused: boolean;
  readonly sentRefused: boolean;
  /** True when `squawk_done` is completing a non-final workflow step rather than the whole task. */
  readonly stepScoped?: boolean | undefined;
  /** Once-per-cycle refusal codes already issued in the current completion cycle. */
  readonly refusedOnceCodes?: ReadonlySet<DoneErrorCode> | undefined;
  /** The logins of the project; absent for the host login. */
  readonly logins?: ProjectLogins | undefined;
}

export interface CompletionObligationBlocker {
  readonly code: DoneErrorCode;
  readonly message: string;
  readonly oncePerCycle?: boolean | undefined;
  readonly registerAutoWait?: (() => void) | undefined;
  /** Open request ids when the blocker uses Squawk's built-in request completion wait. */
  readonly requestIds?: string[] | undefined;
}

export interface CompletionObligationDefinition {
  readonly id: string;
  /** Lower values run first. Ties and unordered obligations retain registration order. */
  readonly order?: number;
  readonly bypassOnHumanFinish?: boolean | undefined;
  /** Whether a pending blocker from this obligation requires a bearer session credential at launch
   *  (default true). Set false for local PR/watch gates that never use task-session delegation APIs. */
  readonly requiresSessionCredential?: boolean | undefined;
  evaluate(ctx: CompletionObligationContext): CompletionObligationBlocker | undefined;
  hasFinishablePending?(store: RunStore, runId: string): boolean;
  noWaitNudge?(ctx: { readonly runId: string; readonly run: RunRecord; readonly store: RunStore }): string | undefined;
  monitorsLiveObligation?(run: RunRecord): boolean;
}

const obligations = createKeyedRegistry<string, CompletionObligationDefinition>({
  name: 'Completion obligations',
  bootHint: 'register every completion obligation, then call sealCompletionObligations() at the runtime boot boundary (boot.ts), or import a testkit that seals it.',
});

function checkShape(definition: CompletionObligationDefinition): void {
  if (typeof definition !== 'object' || definition === null) {
    throw new Error('Completion obligations: an obligation definition must be an object.');
  }
  if (typeof definition.id !== 'string' || definition.id.length === 0) {
    throw new Error(`Completion obligations: invalid id ${JSON.stringify(definition.id)}.`);
  }
  if (definition.order !== undefined && !Number.isFinite(definition.order)) throw new Error('Completion obligations: order must be a finite number.');
  if (typeof definition.evaluate !== 'function') {
    throw new Error(`Completion obligations: '${definition.id}' needs an evaluate function.`);
  }
  if (definition.bypassOnHumanFinish !== undefined && typeof definition.bypassOnHumanFinish !== 'boolean') {
    throw new Error(`Completion obligations: '${definition.id}' bypassOnHumanFinish must be a boolean.`);
  }
  if (definition.requiresSessionCredential !== undefined && typeof definition.requiresSessionCredential !== 'boolean') {
    throw new Error(`Completion obligations: '${definition.id}' requiresSessionCredential must be a boolean.`);
  }
  if (definition.hasFinishablePending !== undefined && typeof definition.hasFinishablePending !== 'function') {
    throw new Error(`Completion obligations: '${definition.id}' hasFinishablePending must be a function.`);
  }
  if (definition.noWaitNudge !== undefined && typeof definition.noWaitNudge !== 'function') {
    throw new Error(`Completion obligations: '${definition.id}' noWaitNudge must be a function.`);
  }
  if (definition.monitorsLiveObligation !== undefined && typeof definition.monitorsLiveObligation !== 'function') {
    throw new Error(`Completion obligations: '${definition.id}' monitorsLiveObligation must be a function.`);
  }
}

/** Throws what `registerCompletionObligation` would throw, without writing. */
export function checkCompletionObligationRegistration(definition: CompletionObligationDefinition): void {
  checkShape(definition);
  obligations.check(definition.id, definition);
}

export function registerCompletionObligation(definition: CompletionObligationDefinition): void {
  checkShape(definition);
  obligations.register(definition.id, definition);
}

export function sealCompletionObligations(): void { obligations.seal(); }

/** Whether the registry is sealed. Never throws. */
export function completionObligationsSealed(): boolean { return obligations.isSealed(); }

/** Registered completion obligations in evaluation order. Throws until sealed. */
export function registeredCompletionObligations(): CompletionObligationDefinition[] {
  return obligations.values().sort((a, b) => (a.order ?? 100) - (b.order ?? 100));
}

/**
 * Evaluate registered obligations in priority order and return the first blocker, if any.
 * Obligations marked `bypassOnHumanFinish` are skipped when `ctx.humanFinish` is true.
 */
export function evaluateCompletionObligations(ctx: CompletionObligationContext): CompletionObligationBlocker | undefined {
  for (const obligation of registeredCompletionObligations()) {
    if (ctx.humanFinish && obligation.bypassOnHumanFinish) continue;
    const blocker = obligation.evaluate(ctx);
    if (blocker) return blocker;
  }
  return undefined;
}

/** Whether any registered obligation reports pending work that human Finish must persist intent for. */
export function hasFinishablePendingObligations(store: RunStore, runId: string): boolean {
  return obligations.values().some(obligation => obligation.hasFinishablePending?.(store, runId) === true);
}

/** Whether any registered obligation currently has pending or finishable work for `run` that needs a session credential. */
export function hasPendingCompletionObligations(store: RunStore, run: RunRecord): boolean {
  if (hasFinishablePendingObligations(store, run.id)) return true;
  const ctx: CompletionObligationContext = {
    runId: run.id,
    run,
    store,
    humanFinish: false,
    incomingRefused: false,
    sentRefused: false,
  };
  return obligations.values().some(
    obligation => obligation.requiresSessionCredential !== false && obligation.evaluate(ctx) !== undefined,
  );
}

/** Additional no-wait nudge sentences contributed by registered obligations, in registration order. */
export function completionObligationNoWaitNudges(ctx: {
  readonly runId: string;
  readonly run: RunRecord;
  readonly store: RunStore;
}): string[] {
  const nudges: string[] = [];
  for (const obligation of obligations.values()) {
    const text = obligation.noWaitNudge?.(ctx);
    if (typeof text === 'string' && text.length > 0) nudges.push(text);
  }
  return nudges;
}

/** Whether the run already holds a wait that monitors a live registered obligation. */
export function monitorsAnyLiveObligation(run: RunRecord): boolean {
  return obligations.values().some(obligation => obligation.monitorsLiveObligation?.(run) === true);
}
