import { randomUUID } from 'node:crypto';
import { DEFAULT_AGENT_ACCOUNT_ID } from '@open-mercato/cezar-contract/agent-profiles';
import { sessionRunner } from '@open-mercato/cezar-contract/run-predicates';
import type { Home } from '../home/home.ts';
import {
  isRuntimeProviderAuthFailure,
  providerAuthChecksDisabled,
  type ProviderAuthService,
  type ProviderId,
  type ProviderStatus,
} from '../core/provider-auth.ts';
import { productEnv } from '../core/product-env.ts';
import type { RunEvent, RunRecord, RunStore } from '../runs/store.ts';
import {
  resolveRuntimeAuthVerificationTarget,
  type RuntimeAuthVerificationTarget,
} from '../workspace/agent-profiles.ts';
import { isRegisteredRunner } from '../core/runner-registry.ts';
import { LEGACY_RUNNER_IDS } from '../core/runner-ids.ts';

const AUTH_ERROR_EVENT_TYPES = new Set(['error', 'session.error', 'note']);

/** Where the self-check's probe is aimed. Injectable so tests can pin the account resolution;
 *  the default reads `~/.cezar/agent-accounts.json` (see {@link resolveRuntimeAuthVerificationTarget}).
 *  Resolving to `null` means "this incident cannot be checked" — only the task records the error. */
export type RuntimeAuthProfileResolver = (
  provider: ProviderId,
  profileId: string | undefined,
  home: Home,
) => Promise<RuntimeAuthVerificationTarget | null>;

interface FailureSource {
  runId: string;
  stepId: string | undefined;
  provider: ProviderId;
  profileId: string | undefined;
  unknown: boolean;
}

function failureSource(run: RunRecord, event: RunEvent): FailureSource {
  const stepId = event.stepId ?? run.currentStepId;
  const step = run.steps.find(({ id }) => id === stepId);
  const removed = step?.removedBackend ?? (step?.backend === undefined ? run.removedRunner : undefined);
  const backend = removed ?? sessionRunner(step, run);
  const provider = LEGACY_RUNNER_IDS.get(backend) ?? backend;
  const runner = sessionRunner(undefined, run);
  // The run's account can only describe a step on the same runner.
  const sameRunner = provider === (LEGACY_RUNNER_IDS.get(runner) ?? runner);
  const account = step?.profileId ?? (sameRunner ? run.agentProfile : undefined);
  const unknown = removed !== undefined || !isRegisteredRunner(provider) || (stepId !== undefined && !step);
  const profileId = account === DEFAULT_AGENT_ACCOUNT_ID ? undefined : account;
  return { runId: run.id, stepId, provider, unknown, profileId };
}

function recordFailure(store: RunStore, source: FailureSource, incident?: string): void {
  const { runId, provider, stepId } = source;
  // An absent profileId is not a default account. It marks a task-only diagnostic.
  const profileId = incident === undefined ? undefined : source.profileId ?? DEFAULT_AGENT_ACCOUNT_ID;
  const duplicate = store.eventLog.readEvents(runId).some((candidate) =>
    candidate.type === 'provider-auth-required' && candidate.provider === provider
    && candidate.profileId === profileId
    && (incident === undefined ? candidate.stepId === stepId : candidate.authFailureId === incident));
  if (duplicate) return;
  store.eventLog.appendEvent(runId, {
    type: 'provider-auth-required', provider, authFailureId: incident ?? randomUUID(),
    ...(profileId === undefined ? {} : { profileId }),
    ...(stepId === undefined ? {} : { stepId }),
  });
}

/** Resolve named accounts before reporting them. Share a pending lookup so concurrent
 * lines report in arrival order, before the first generation can start its probe. */
function sharedLookup(resolveProfile: RuntimeAuthProfileResolver): RuntimeAuthProfileResolver {
  const pending = new Map<string, ReturnType<RuntimeAuthProfileResolver>>();
  return (provider, id, home) => {
    const key = JSON.stringify([provider, id]);
    const current = pending.get(key);
    if (current) return current;
    const lookup = resolveProfile(provider, id, home).catch(() => null).finally(() => pending.delete(key));
    pending.set(key, lookup);
    return lookup;
  };
}

export function watchProviderRuntimeAuthFailures(
  store: RunStore,
  providerAuth: ProviderAuthService,
  onProviderStatus: (status: ProviderStatus) => void,
  resolveProfile: RuntimeAuthProfileResolver = resolveRuntimeAuthVerificationTarget,
  home: Home,
): () => void {
  const lookup = sharedLookup(resolveProfile);
  const observe = async (source: FailureSource): Promise<void> => {
    if (source.unknown) return recordFailure(store, source);
    const { provider, profileId } = source;
    // Default failures are known synchronously, including during boot recovery.
    const named = profileId === undefined ? undefined : await lookup(provider, profileId, home);
    if (profileId !== undefined && (named?.kind !== 'profile' || named.id !== profileId)) {
      return recordFailure(store, source);
    }
    const report = profileId === undefined
      ? providerAuth.reportRuntimeAuthFailure(provider)
      : providerAuth.reportRuntimeAuthFailure(provider, profileId);
    if (!report) return;
    if (report.transitioned) onProviderStatus(report.status);
    recordFailure(store, source, report.status.authFailureId);
    if (!report.transitioned) return;

    // Let all lines waiting on this lookup advance the generation before verification.
    const target = await (named ?? resolveProfile(provider, undefined, home));
    if (!target || (profileId === undefined && target.kind !== 'default')) return;
    const profile = target.kind === 'profile' ? { id: target.id, configDir: target.configDir } : undefined;
    const recovered = await providerAuth.verifyRuntimeAuthFailure(provider, profile, { generation: report.generation });
    if (recovered) onProviderStatus(recovered);
  };

  const onEvent = ({ runId, event }: { runId: string; event: RunEvent }): void => {
    if (!AUTH_ERROR_EVENT_TYPES.has(event.type)) return;
    const message = event.message;
    if (typeof message !== 'string' || !isRuntimeProviderAuthFailure(message)) return;

    const run = store.getRun(runId);
    if (!run) return;
    if (productEnv('DRY_RUN') === '1' || providerAuthChecksDisabled()) return;
    void observe(failureSource(run, event)).catch(() => {});
  };

  return store.lifecycle.subscribe({ 'run.event': onEvent });
}

/**
 * Process-wide dedupe for store observation. The same boot store is wired
 * before recovery and again when the HTTP app is constructed; lazy stores are
 * wired both at creation and at the existing context-built hook. One listener
 * per RunStore keeps those lifecycle overlaps harmless.
 */
export class ProviderRuntimeAuthObserver {
  private readonly watched = new WeakSet<RunStore>();

  constructor(
    private readonly providerAuth: ProviderAuthService,
    private readonly onProviderStatus: (status: ProviderStatus) => void,
    private readonly resolveProfile: RuntimeAuthProfileResolver = resolveRuntimeAuthVerificationTarget,
    private readonly home: Home,
  ) {}

  /** Returns the unsubscribe on the first watch of `store`, and a no-op on a repeat. */
  watch(store: RunStore): () => void {
    if (this.watched.has(store)) return () => {};
    this.watched.add(store);
    return watchProviderRuntimeAuthFailures(store, this.providerAuth, this.onProviderStatus, this.resolveProfile, this.home);
  }
}

/**
 * Boot ordering seam: observation must exist before recovery starts because a
 * resumed runner can emit its first normalized error before recover() returns.
 */
export async function recoverWithProviderRuntimeAuthObservation(
  store: RunStore,
  recover: () => Promise<void>,
  observer: ProviderRuntimeAuthObserver,
): Promise<void> {
  observer.watch(store);
  await recover();
}
