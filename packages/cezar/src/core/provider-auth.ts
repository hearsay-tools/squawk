import { productEnv } from './product-env.ts';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { profileEnv } from './agent-profiles.ts';
import { withEnvPrefix } from './shell-env.ts';
import type { RunnerLogin } from './runner-definition.ts';
import { registeredRunners, runnerDefinition } from './runner-registry.ts';

/** A provider of agent sessions: a runner id. The registered runners (`core/runner-registry.ts`)
 *  are the ones this process knows. */
export type ProviderId = string;
export type ProviderConnectionState =
  | 'connected'
  | 'disconnected'
  | 'not-installed'
  | 'unknown';

export interface ProviderStatus {
  provider: ProviderId;
  status: ProviderConnectionState;
  enabled?: boolean;
  hint?: string;
  requiresAccountHome?: boolean;
  authFailureId?: string;
  /** Which agent account this row describes (spec 2026-07-29-agent-profiles). Absent on the rows
   *  `status()` builds — that route answers for the discovered default only, and stays exactly
   *  as wide as it has always been. Stamped in by `profileStatus()`. */
  profileId?: string;
}

export interface ProviderStatusResponse {
  providers: ProviderStatus[];
}

export interface ProviderCommandResult {
  stdout: string;
  stderr: string;
  exitCode: number | null;
  errorCode?: string | undefined;
  timedOut?: boolean;
}

export type RunProviderCommand = (
  executable: string,
  args: readonly string[],
  timeoutMs: number,
  /** Extra environment for the probe — how an agent profile's config dir reaches the CLI (spec
   *  2026-07-29-agent-profiles). Optional so every existing caller and the test kit keep their
   *  three-argument signature; absent means the default profile, which needs nothing. */
  env?: Record<string, string>,
  /** Per-descriptor command options. Optional and passed only by a descriptor that declares
   *  one, so every other provider's probe keeps its exact call shape. */
  options?: ProviderCommandOptions,
) => Promise<ProviderCommandResult>;

export interface ProviderCommandOptions {
  /** stdout/stderr ceiling in bytes; absent means the 256 KiB default. */
  maxBuffer?: number;
}

/**
 * The explicit environment lock delegates model and credential configuration
 * to each native coding agent. In that mode Squawk must not second-guess the
 * agent's own credentials through the provider checks introduced by #652.
 *
 * Config-file model locks intentionally do not disable the checks: this bypass
 * is an operator-level process policy and only the exact documented `1` opts in.
 */
export function providerAuthChecksDisabled(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return productEnv('AGENT_MODELS_LOCKED', env) === '1';
}

const DEFAULT_MAX_BUFFER = 256 * 1024;

const COMMAND_TIMEOUT_MS = 10_000;
/**
 * Asymmetric display cache lifetimes: keep connected answers longer; recheck negatives sooner.
 * Actions verify before refusing. Runtime incidents override ordinary cached status.
 */
const CONNECTED_TTL_MS = 10 * 60_000;
const UNSETTLED_TTL_MS = 60_000;

/**
 * How long before the same account may be self-checked again after a runtime rejection
 * (`verifyRuntimeAuthFailure`).
 *
 * A latch is raised from a PATTERN MATCH on a runner's error text, and a single failing run can emit
 * several auth-shaped lines in a row. Without a floor, each line that re-latches after a successful
 * self-check would buy its own CLI spawn. One self-check a minute is plenty for the case this exists
 * for — a rejection that was transient against credentials that are still valid — and it bounds the
 * pathological case (a CLI that reports logged in while the vendor keeps rejecting the token) to one
 * probe per minute instead of one per error line.
 */
const RUNTIME_AUTH_VERIFY_COOLDOWN_MS = 60_000;

/** The lifetime for a set of rows: minutes only when EVERY row is connected. A mixed answer takes
 *  the short window, because the not-connected row in it is the one that might self-heal.
 *
 *  KNOWN COARSENESS: the window applies to the whole three-provider response, so one logged-out
 *  provider drags the two connected ones into re-probing with it. That is wasted work rather than a
 *  wrong answer, and it is now paid in the background; fixing it properly means per-provider
 *  timestamps and merging partial probe results. */
function cacheTtlFor(rows: readonly ProviderStatus[]): number {
  return rows.every((row) => row.status === 'connected') ? CONNECTED_TTL_MS : UNSETTLED_TTL_MS;
}
const UNKNOWN_HINT = 'Authentication could not be verified. Try again.';
const TIMEOUT_HINT = 'Authentication check timed out. Try again.';
const RUNTIME_AUTH_HINT =
  'Authentication failed during a task. Recheck this account.';
const RUNTIME_AUTH_FAILURE_PATTERNS = [
  /\b(?:failed to authenticate|authentication failed|unauthenticated|unauthorized)\b/i,
  /\bproviderautherror\b/i,
  /\b(?:oauth|access|refresh)?\s*token\b.{0,80}\b(?:revoked|expired|invalid)\b/i,
  /\b(?:revoked|expired|invalid)\b.{0,80}\b(?:oauth|access|refresh)?\s*token\b/i,
  /\b(?:oauth|token|credential|unauthorized|unauthenticated)\b.{0,80}\b401\b/i,
  /\b401\b.{0,80}\b(?:oauth|token|credential|unauthorized|unauthenticated)\b/i,
] as const;
const RUNTIME_API_KEY_FAILURE_PATTERNS = [
  // Vendor-shaped errors can carry a process prefix before the actual
  // authentication error, so anchor on that explicit error label.
  /\b(?:api|authentication|auth)\s*error\b\s*[:=-]\s*(?:(?:http\s+)?401\b[\s:=-]*)?(?:(?:revoked|expired|invalid)\s+(?:api[-\s]?key|x-api-key)|(?:api[-\s]?key|x-api-key)\s*(?:(?:is|was|has been)\s+|[:=-]\s*)?(?:revoked|expired|invalid))\b/i,
  // Otherwise require the credential rejection to be the complete line,
  // optionally introduced by a generic error label or 401 status. This keeps
  // implementation notes such as "coverage for invalid API key handling"
  // from looking like live authentication failures.
  /(?:^|\r?\n)\s*(?:error\s*[:=-]\s*)?(?:(?:http\s+)?401\b[\s:=-]*)?(?:(?:revoked|expired|invalid)\s+(?:api[-\s]?key|x-api-key)|(?:api[-\s]?key|x-api-key)\s+(?:(?:is|was|has been)\s+)?(?:revoked|expired|invalid))\s*(?:[.!]|$)/im,
] as const;

export function isRuntimeProviderAuthFailure(message: string): boolean {
  return [...RUNTIME_AUTH_FAILURE_PATTERNS, ...RUNTIME_API_KEY_FAILURE_PATTERNS]
    .some((pattern) => pattern.test(message));
}

function defaultRunProviderCommand(
  executable: string,
  args: readonly string[],
  timeoutMs: number,
  env?: Record<string, string>,
  options?: ProviderCommandOptions,
): Promise<ProviderCommandResult> {
  return new Promise((resolve) => {
    execFile(
      executable,
      args,
      {
        timeout: timeoutMs,
        windowsHide: true,
        maxBuffer: options?.maxBuffer ?? DEFAULT_MAX_BUFFER,
        // Inherit, then override: an auth probe is a short read-only CLI call, not a spawned
        // agent, so it does not go through `buildChildEnv`'s allowlist — the CLI still needs the
        // host's PATH and HOME to run at all. `env` is only ever a profile's config-dir variable.
        ...(env && Object.keys(env).length > 0 ? { env: { ...process.env, ...env } } : {}),
      },
      (error, stdout, stderr) => {
        const commandError = error as (NodeJS.ErrnoException & {
          killed?: boolean;
          signal?: string | null;
        }) | null;
        const code = commandError?.code;
        resolve({
          stdout: String(stdout),
          stderr: String(stderr),
          exitCode: typeof code === 'number' ? code : error ? null : 0,
          errorCode: typeof code === 'string' ? code : undefined,
          timedOut: commandError?.code === 'ETIMEDOUT'
            || (commandError?.killed === true && commandError.signal === 'SIGTERM'),
        });
      },
    );
  });
}

function quoteExecutable(executable: string, platform: NodeJS.Platform): string {
  if (platform === 'win32') {
    return `"${executable.replace(/[%&!"]/g, '^$&')}"`;
  }
  return `'${executable.replaceAll("'", "'\\''")}'`;
}

/** The per-account cache key. ONE definition: a probe that wrote under a different spelling than
 *  a peek reads would silently make every peek a miss, and every page load pay for a CLI spawn. */
function profileCacheKey(provider: ProviderId, profileId = 'default'): string {
  return `${provider}\u0000${profileId}`;
}

/** The login data of a registered runner (the definition's `login` part). */
function loginFor(provider: ProviderId): RunnerLogin {
  return runnerDefinition(provider).login;
}

interface RuntimeAuthFailure {
  generation: number;
  authFailureId: string;
}

/** One authoritative runtime authentication incident. The identifier is opaque
 * and stable until the user explicitly acknowledges that exact incident. */
export interface RuntimeAuthFailureReport {
  status: ProviderStatus & {
    status: 'disconnected';
    authFailureId: string;
  };
  /** The incident's generation at report time. A self-check that starts asynchronously (the
   *  runtime watcher resolves the failing account first) carries it through so the check can
   *  stand down when a newer failure replaced the incident it was triggered by. */
  generation: number;
  /** True only for the account latch edge, so callers can fan out one coarse
   * status update while every affected task still records its own callout. */
  transitioned: boolean;
}

/** One deferred re-verification when the cooldown declines a check. Detached and unref'd by
 *  default; tests capture the retry instead of waiting out the window. */
function defaultScheduleRuntimeRetry(fn: () => void, delayMs: number): () => void {
  const timer = setTimeout(fn, delayMs);
  timer.unref();
  return () => clearTimeout(timer);
}

export class ProviderAuthService {
  private readonly runCommand: RunProviderCommand;
  private readonly now: () => number;
  private readonly platform: NodeJS.Platform;
  private readonly createAuthFailureId: () => string;
  private readonly scheduleRuntimeRetry: (fn: () => void, delayMs: number) => () => void;
  private readonly runtimeFailures = new Map<string, RuntimeAuthFailure>();
  /** One self-check at a time per account, and not more often than the cooldown. Both guard the
   *  same thing — a CLI spawn per auth-shaped error line — from the two directions it can arrive
   *  from: concurrently, and in quick succession. */
  private readonly verifyingRuntimeFailures = new Set<string>();
  private readonly lastRuntimeVerification = new Map<string, number>();
  /** One pending cooldown-expiry re-check per account, cancellable. See
   *  {@link ProviderAuthService.scheduleRuntimeVerification}. */
  private readonly deferredRuntimeVerifications = new Map<string, () => void>();
  private nextRuntimeFailureGeneration = 0;
  private nextProbeGeneration = 0;
  /** Order completed probes independently of evictable answers. Discarding an account fences old probes too. */
  private readonly probeFence = new Map<string, number>();
  private readonly discardedAt = new Map<string, number>();
  private completed?: {
    response: ProviderStatusResponse;
    timestamp: number;
  };
  private inFlight?: {
    raw: Promise<ProviderStatusResponse>;
    visible: Promise<ProviderStatusResponse>;
  } | undefined;
  /** Raw status by account. Probe start order fences late writes, including full refreshes. */
  private readonly completedProfiles = new Map<string, { status: ProviderStatus; timestamp: number }>();
  private readonly inFlightProfiles = new Map<string, Promise<ProviderStatus>>();

  constructor(options?: {
    runCommand?: RunProviderCommand;
    now?: () => number;
    platform?: NodeJS.Platform;
    createAuthFailureId?: (() => string) | undefined;
    scheduleRuntimeRetry?: (fn: () => void, delayMs: number) => () => void;
  }) {
    this.runCommand = options?.runCommand ?? defaultRunProviderCommand;
    this.now = options?.now ?? Date.now;
    this.platform = options?.platform ?? process.platform;
    this.createAuthFailureId = options?.createAuthFailureId ?? randomUUID;
    this.scheduleRuntimeRetry = options?.scheduleRuntimeRetry ?? defaultScheduleRuntimeRetry;
  }

  /**
   * Serve known status while refreshing expired entries in the background. A cold cache or
   * refresh:true waits for a probe.
   */
  status(options?: { refresh?: boolean }): Promise<ProviderStatusResponse> {
    if (productEnv('DRY_RUN') === '1' || providerAuthChecksDisabled()) {
      return Promise.resolve({
        providers: registeredRunners().map(({ id }) => ({ provider: id, status: 'connected' })),
      });
    }

    if (options?.refresh) {
      // Joining a probe already running satisfies "true now" and preserves the in-flight identity
      // contract (one shared promise for concurrent callers).
      return this.inFlight ? this.inFlight.visible : this.startFreshProbe().visible;
    }
    if (this.completed) {
      // Checked BEFORE `inFlight` on purpose: a reader arriving during a background revalidation
      // must be served from cache, not attached to the probe it was meant to avoid.
      if (this.now() - this.completed.timestamp >= cacheTtlFor(this.completed.response.providers)) {
        if (!this.inFlight) void this.startFreshProbe().raw.catch(() => {});
      }
      return Promise.resolve(this.withRuntimeFailures(this.completed.response));
    }
    if (this.inFlight) return this.inFlight.visible;
    return this.startFreshProbe().visible;
  }

  runtimeFailureId(provider: ProviderId, profileId?: string): string | undefined {
    return this.runtimeFailures.get(profileCacheKey(provider, profileId))?.authFailureId;
  }

  runtimeFailureGeneration(provider: ProviderId, profileId?: string): number | undefined {
    return this.runtimeFailures.get(profileCacheKey(provider, profileId))?.generation;
  }

  reportRuntimeAuthFailure(provider: ProviderId, profileId?: string): RuntimeAuthFailureReport | null {
    if (productEnv('DRY_RUN') === '1' || providerAuthChecksDisabled()) return null;
    const key = profileCacheKey(provider, profileId);
    const current = this.runtimeFailures.get(key);
    const failure: RuntimeAuthFailure = {
      generation: ++this.nextRuntimeFailureGeneration,
      authFailureId: current?.authFailureId ?? this.createAuthFailureId(),
    };
    this.runtimeFailures.set(key, failure);
    return {
      status: {
        provider,
        status: 'disconnected',
        hint: RUNTIME_AUTH_HINT,
        authFailureId: failure.authFailureId,
        ...(profileId && profileId !== 'default' ? { profileId } : {}),
      },
      generation: failure.generation,
      transitioned: current === undefined,
    };
  }

  /** Test seam for acknowledging an incident. Recovery must also check its generation. */
  clearRuntimeAuthFailure(provider: ProviderId, authFailureId: string, profileId?: string): boolean {
    const key = profileCacheKey(provider, profileId);
    const current = this.runtimeFailures.get(key);
    if (!current || current.authFailureId !== authFailureId) return false;
    this.runtimeFailures.delete(key);
    return true;
  }

  /**
   * Verify the observed runtime incident with the failing account’s native CLI. Clear only a
   * connected result for the same generation. Coalesce probes; a cooldown decline schedules one
   * deferred check. Return recovered status or null.
   */
  async verifyRuntimeAuthFailure(
    provider: ProviderId,
    profile?: { id: string; configDir: string | null },
    observed?: { generation: number },
  ): Promise<ProviderStatus | null> {
    if (productEnv('DRY_RUN') === '1' || providerAuthChecksDisabled()) return null;
    const key = profileCacheKey(provider, profile?.id);
    const failure = this.runtimeFailures.get(key);
    if (!failure) return null;
    const expectedGeneration = observed?.generation ?? failure.generation;
    if (failure.generation !== expectedGeneration) return null;
    if (this.verifyingRuntimeFailures.has(key)) return null;
    const lastVerifiedAt = this.lastRuntimeVerification.get(key);
    if (lastVerifiedAt !== undefined && this.now() - lastVerifiedAt < RUNTIME_AUTH_VERIFY_COOLDOWN_MS) {
      this.scheduleRuntimeVerification(
        provider,
        profile,
        RUNTIME_AUTH_VERIFY_COOLDOWN_MS - (this.now() - lastVerifiedAt),
        expectedGeneration,
      );
      return null;
    }

    this.verifyingRuntimeFailures.add(key);
    try {
      this.lastRuntimeVerification.set(key, this.now());
      const result = await this.recheckAccount(provider, profile);
      return result.status === 'connected' ? result : null;
    } finally {
      this.verifyingRuntimeFailures.delete(key);
    }
  }

  /** Explicit recovery always probes. Only the incident seen at probe start may be cleared. */
  async recheckAccount(
    provider: ProviderId,
    profile?: { id: string; configDir: string | null },
  ): Promise<ProviderStatus> {
    const profileId = profile?.id === 'default' ? undefined : profile?.id;
    const identity = profileId ? { provider, profileId } : { provider };
    if (productEnv('DRY_RUN') === '1' || providerAuthChecksDisabled()) {
      return { ...identity, status: 'connected' };
    }
    const key = profileCacheKey(provider, profileId);
    const incident = this.runtimeFailures.get(key);
    const generation = ++this.nextProbeGeneration;
    const probed = await this.probe(provider, profile?.configDir)
      .catch((): ProviderStatus => ({ provider, status: 'unknown', hint: UNKNOWN_HINT }));
    const row = { ...probed, ...identity };
    if (this.runtimeFailures.get(key) !== incident || (this.probeFence.get(key) ?? 0) > generation) {
      // A stale probe cannot authorize sign-in, even if the incident kept its public id.
      const authFailureId = this.runtimeFailureId(provider, profileId);
      return { ...identity, status: 'unknown', ...(authFailureId ? { authFailureId } : {}) };
    }
    this.rememberAccount(row, generation);
    if (incident && row.status === 'connected') this.runtimeFailures.delete(key);
    if (incident && row.status === 'unknown') return { ...row, authFailureId: incident.authFailureId };
    return this.effectiveStatus(row);
  }

  /**
   * Schedule one cooldown retry bound to its account aim and incident generation. Replace earlier
   * retries; a cleared or changed incident makes the retry a no-op.
   */
  private scheduleRuntimeVerification(
    provider: ProviderId,
    profile: { id: string; configDir: string | null } | undefined,
    delayMs: number,
    generation: number,
  ): void {
    const key = profileCacheKey(provider, profile?.id);
    this.deferredRuntimeVerifications.get(key)?.();
    const cancel = this.scheduleRuntimeRetry(() => {
      this.deferredRuntimeVerifications.delete(key);
      void this.verifyRuntimeAuthFailure(provider, profile, { generation }).catch(() => {});
    }, Math.max(delayMs, 0));
    this.deferredRuntimeVerifications.set(key, cancel);
  }

  /** Keep raw rows by account so a late full probe can preserve newer individual corrections. */
  private rememberAccount(row: ProviderStatus, generation: number, fullRefresh = false): ProviderStatus {
    const key = profileCacheKey(row.provider, row.profileId);
    if ((this.probeFence.get(key) ?? 0) > generation) {
      return this.completedProfiles.get(key)?.status ?? { ...row, status: 'unknown' };
    }
    this.probeFence.set(key, generation);
    this.completedProfiles.set(key, { status: row, timestamp: this.now() });
    if (!fullRefresh && !row.profileId && this.completed) {
      this.completed.response = {
        providers: this.completed.response.providers.map(old => old.provider === row.provider ? row : old),
      };
    }
    return row;
  }

  /**
   * The command that logs `provider` in, as a copyable one-liner.
   *
   * `configDir` points the login at a specific agent account (spec 2026-07-29-agent-profiles) —
   * without it, "Connect" on a second Claude account would sign the user into the FIRST one and
   * report success. Returns `null` when the dir cannot be embedded safely on this platform, and
   * the caller must then refuse rather than fall back to the bare command: a login aimed at the
   * wrong account is the failure this whole path exists to prevent.
   */
  loginCommand(provider: ProviderId, configDir?: string | null): string | null {
    const login = loginFor(provider);
    if (login.loginArgs === null) return null;
    const command = [quoteExecutable(login.executable(), this.platform), ...login.loginArgs].join(' ');
    const env = configDir ? profileEnv(provider, configDir) : {};
    return withEnvPrefix(command, env, this.platform);
  }

  installHint(provider: ProviderId): string {
    return loginFor(provider).installHint;
  }

  /** Explain a refused terminal sign-in without offering a different account's command. */
  loginRefusalHint(provider: ProviderId, configDir: string): string {
    return loginFor(provider).loginArgs === null ? runnerDefinition(provider).display.loginCommand
      : `This account's folder cannot be used in a terminal command: ${configDir}`;
  }

  private effectiveStatus(row: ProviderStatus): ProviderStatus {
    const authFailureId = this.runtimeFailureId(row.provider, row.profileId);
    if (authFailureId === undefined) return row;
    if (row.status === 'not-installed') return { ...row, authFailureId };
    return { ...row, status: 'disconnected', hint: RUNTIME_AUTH_HINT, authFailureId };
  }

  private withRuntimeFailures(response: ProviderStatusResponse): ProviderStatusResponse {
    if (this.runtimeFailures.size === 0) return response;
    return { providers: response.providers.map(row => this.effectiveStatus(row)) };
  }

  private startFreshProbe(): {
    raw: Promise<ProviderStatusResponse>;
    visible: Promise<ProviderStatusResponse>;
  } {
    const generation = ++this.nextProbeGeneration;
    const raw = Promise.all(registeredRunners().map(({ id }) => this.probe(id)))
      .then((providers) => {
        const response = { providers: providers.map(row => this.rememberAccount(row, generation, true)) };
        this.completed = { response, timestamp: this.now() };
        return response;
      });
    // One derived visible promise per raw probe preserves the historical
    // in-flight identity contract while still consulting the current latch
    // only after the async vendor commands resolve.
    const probe = {
      raw,
      visible: raw.then((response) => this.withRuntimeFailures(response)),
    };
    this.inFlight = probe;
    void raw.finally(() => {
      if (this.inFlight === probe) this.inFlight = undefined;
    });
    return probe;
  }

  /**
   * Probe one named account, cached by provider and profile id. Keep default status unchanged. Apply
   * only this account’s runtime incident. With auth checks off
   * (`AGENT_MODELS_LOCKED`) every account reads connected, as `status()` does, so the cockpit and the
   * start gate never drop a named account the native agent authenticates (hearsay-tools/squawk#4116).
   */
  async profileStatus(
    provider: ProviderId,
    profile: { id: string; configDir: string | null },
  ): Promise<ProviderStatus> {
    if (productEnv('DRY_RUN') === '1' || providerAuthChecksDisabled()) {
      return { provider, status: 'connected', profileId: profile.id };
    }
    const key = profileCacheKey(provider, profile.id);
    const cached = this.completedProfiles.get(key);
    if (this.runtimeFailures.has(key) || (cached && this.now() - cached.timestamp < cacheTtlFor([cached.status]))) {
      return this.peekProfileStatus(provider, profile.id)!;
    }
    const pending = this.inFlightProfiles.get(key);
    if (pending) return pending;
    const generation = ++this.nextProbeGeneration;
    const probe = this.probe(provider, profile.configDir)
      .then((status) => {
        const row = profile.id === 'default' ? status : { ...status, profileId: profile.id };
        if ((this.discardedAt.get(key) ?? 0) > generation) return { provider, status: 'unknown' as const, profileId: profile.id };
        this.rememberAccount(row, generation);
        return { ...this.effectiveStatus(row), profileId: profile.id };
      })
      .finally(() => {
        if (this.inFlightProfiles.get(key) === probe) this.inFlightProfiles.delete(key);
      });
    this.inFlightProfiles.set(key, probe);
    return probe;
  }

  /** A removed or repointed account must not pass its incident or pending probe to its replacement. */
  discardAccount(provider: ProviderId, profileId: string): void {
    const key = profileCacheKey(provider, profileId);
    this.probeFence.set(key, ++this.nextProbeGeneration);
    this.discardedAt.set(key, this.nextProbeGeneration);
    this.deferredRuntimeVerifications.get(key)?.();
    this.deferredRuntimeVerifications.delete(key);
    this.lastRuntimeVerification.delete(key);
    this.runtimeFailures.delete(key);
    this.completedProfiles.delete(key);
    this.inFlightProfiles.delete(key);
  }

  /**
   * Drop a cached per-account answer — used when an account's dir changes under us.
   *
   * TARGETED by default, because this cache is warmed at boot and is meant to survive: clearing
   * every account because ONE was repointed would throw away knowledge that is still true and make
   * the other accounts re-probe. Called with no argument it clears everything, which is what a
   * shutdown or a whole-store reload wants.
   */
  forgetProfileStatus(provider?: ProviderId, profileId?: string): void {
    if (provider === undefined || profileId === undefined) {
      this.completedProfiles.clear();
      return;
    }
    this.completedProfiles.delete(profileCacheKey(provider, profileId));
  }

  /**
   * Read cached account status without spawning or enforcing TTL. Inventory callers can show
   * last-known status; callers needing a fresh answer must probe.
   */
  peekProfileStatus(provider: ProviderId, profileId: string): ProviderStatus | undefined {
    if (productEnv('DRY_RUN') === '1' || providerAuthChecksDisabled()) {
      return { provider, status: 'connected', profileId };
    }
    const key = profileCacheKey(provider, profileId);
    const cached = this.completedProfiles.get(key)?.status;
    if (!cached && !this.runtimeFailures.has(key)) return undefined;
    const row: ProviderStatus = cached ?? { provider, profileId, status: 'unknown' };
    return { ...this.effectiveStatus(row), profileId };
  }

  /** The cached default-profile rows, or `undefined` when the probe has never completed. Same
   *  no-spawn contract as {@link peekProfileStatus}. */
  peekStatus(): ProviderStatusResponse | undefined {
    if (productEnv('DRY_RUN') === '1' || providerAuthChecksDisabled()) {
      return { providers: registeredRunners().map(({ id }) => ({ provider: id, status: 'connected' })) };
    }
    if (!this.completed) return undefined;
    return this.withRuntimeFailures(this.completed.response);
  }

  private async probe(provider: ProviderId, configDir?: string | null): Promise<ProviderStatus> {
    const login = loginFor(provider);
    let result: ProviderCommandResult;
    // The default profile is probed with the SAME three-argument call it always was — no
    // trailing `undefined`. `runCommand` is an injected seam, and handing every existing
    // implementation an extra argument it never asked for would be a change in the zero-config
    // path for no gain.
    const env = configDir ? profileEnv(provider, configDir) : undefined;
    try {
      result = await (login.maxBuffer !== undefined
        ? this.runCommand(login.executable(), login.statusArgs, COMMAND_TIMEOUT_MS, env, { maxBuffer: login.maxBuffer })
        : env === undefined
          ? this.runCommand(login.executable(), login.statusArgs, COMMAND_TIMEOUT_MS)
          : this.runCommand(login.executable(), login.statusArgs, COMMAND_TIMEOUT_MS, env));
    } catch {
      return { provider, status: 'unknown', hint: UNKNOWN_HINT };
    }
    if (result.errorCode === 'ENOENT') {
      return { provider, status: 'not-installed', hint: login.installHint };
    }
    if (result.timedOut) {
      return { provider, status: 'unknown', hint: TIMEOUT_HINT };
    }
    if (result.errorCode) {
      return { provider, status: 'unknown', hint: UNKNOWN_HINT };
    }
    const parser = await runnerDefinition(provider).loadLogin();
    const status = parser.inspect
      ? await parser.inspect(result, { ...process.env, ...env }).catch(() => null)
      : parser.parse(result);
    if (status !== null) {
      const hint = parser.hint?.({ ...process.env, ...env }, status);
      const requiresAccountHome = parser.requiresAccountHome?.({ ...process.env, ...env });
      return { provider, status, ...(hint ? { hint } : {}), ...(requiresAccountHome !== undefined ? { requiresAccountHome } : {}) };
    }
    return { provider, status: 'unknown', hint: UNKNOWN_HINT };
  }
}
