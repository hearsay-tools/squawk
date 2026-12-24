/**
 * Process-wide sealed execution provider registry (ADR 0090). A task's `executionPolicy` names one
 * provider, which wraps every command Squawk starts for that task. Register first, seal at
 * `boot.ts`, read. Every failure here refuses the launch or the spawn; none runs the command bare.
 */
import type { ExecutionPolicy } from '@open-mercato/cezar-contract';
import { executionProviderIdSchema } from '@open-mercato/cezar-contract/execution-policy';
import { createKeyedRegistry } from './registry.ts';
import type { SpawnScope, SpawnWrapContext, WrappedCommand } from './spawn-scope.ts';

/** The policy's stored `config`: a frozen copy, so a provider cannot change the record. */
export type ExecutionProviderConfig = Readonly<Record<string, unknown>>;

/** The facts of one agent launch, final except for what the runner's adapter adds to `env`. */
export interface ExecutionPrepareContext {
  readonly runId: string;
  readonly repoRoot: string;
  readonly runner: string;
  readonly cwd: string;
  readonly env: Readonly<Record<string, string>>;
  /** Directories outside `cwd` that the agent session is given access to. */
  readonly additionalDirectories: readonly string[];
  readonly config: ExecutionProviderConfig;
}

/** What `prepare` hands to every `wrap` of the same agent launch. */
export interface PreparedExecutionPolicy {
  readonly state?: unknown;
  /** Releases what `prepare` started. Called once, when the launch ends or is refused. */
  dispose?(): void | Promise<void>;
}

export interface ExecutionWrapContext extends SpawnWrapContext {
  readonly runId: string;
  readonly config: ExecutionProviderConfig;
  /** Set for an agent launch (`agent-session`, `agent-mcp`) only. */
  readonly runner?: string | undefined;
  /** Set for an agent launch only. */
  readonly additionalDirectories?: readonly string[] | undefined;
  /** What `prepare` returned for this agent launch. Undefined for every other purpose. */
  readonly prepared?: PreparedExecutionPolicy | undefined;
}

export interface ExecutionProviderDefinition {
  /** The id an `executionPolicy.provider` names: trimmed, 1 to 64 characters, no control characters. */
  readonly id: string;
  readonly label?: string | undefined;
  /** Runs before each agent launch. A throw or a rejection refuses the launch. */
  prepare?(context: ExecutionPrepareContext): Promise<PreparedExecutionPolicy | undefined> | PreparedExecutionPolicy | undefined;
  /** Synchronous. A throw or an invalid result refuses the spawn. */
  wrap(file: string, args: readonly string[], context: ExecutionWrapContext): WrappedCommand;
}

/** The agent launch a scope belongs to; absent for setup, check, teardown and preview commands. */
export interface ExecutionLaunch {
  readonly runner: string;
  readonly additionalDirectories: readonly string[];
  readonly prepared: PreparedExecutionPolicy | undefined;
}

/** The task's execution policy refused a launch or a spawn. The message names the provider. */
export class ExecutionPolicyError extends Error {
  constructor(provider: string, reason: string) {
    super(`Execution policy '${provider}' refused to start the process: ${reason}`);
    this.name = 'ExecutionPolicyError';
  }
}

const providers = createKeyedRegistry<string, ExecutionProviderDefinition>({
  name: 'Execution providers',
  bootHint: 'register every execution provider, then call sealExecutionProviders() at the runtime boot boundary (boot.ts), or import a testkit that seals it.',
});

function checkShape(definition: ExecutionProviderDefinition): void {
  if (typeof definition !== 'object' || definition === null) throw new Error('Execution providers: a provider definition must be an object.');
  if (!executionProviderIdSchema.safeParse(definition.id).success) throw new Error(`Execution providers: invalid id ${JSON.stringify(definition.id)}.`);
  if (definition.label !== undefined && typeof definition.label !== 'string') throw new Error(`Execution providers: '${definition.id}' has a label that is not a string.`);
  if (definition.prepare !== undefined && typeof definition.prepare !== 'function') throw new Error(`Execution providers: '${definition.id}' has a prepare that is not a function.`);
  if (typeof definition.wrap !== 'function') throw new Error(`Execution providers: '${definition.id}' needs a wrap function.`);
}

/** Throws what `registerExecutionProvider` would throw, without writing. */
export function checkExecutionProviderRegistration(definition: ExecutionProviderDefinition): void {
  checkShape(definition);
  providers.check(definition.id, definition);
}

export function registerExecutionProvider(definition: ExecutionProviderDefinition): void {
  checkShape(definition);
  providers.register(definition.id, definition);
}

export function sealExecutionProviders(): void { providers.seal(); }

/** Whether the registry is sealed. Never throws. */
export function executionProvidersSealed(): boolean { return providers.isSealed(); }

/** Whether a task may name `id`. Throws until sealed. */
export function hasExecutionProvider(id: string): boolean { return providers.has(id); }

const reasonOf = (error: unknown): string => error instanceof Error ? error.message : String(error);

function providerOf(policy: ExecutionPolicy): ExecutionProviderDefinition {
  const provider = providers.get(policy.provider);
  if (!provider) throw new ExecutionPolicyError(policy.provider, 'no loaded plugin registers this execution provider');
  return provider;
}

function deepFreeze<T>(value: T): T {
  if (typeof value === 'object' && value !== null && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) deepFreeze(child);
  }
  return value;
}

const configOf = (policy: ExecutionPolicy): ExecutionProviderConfig => deepFreeze(structuredClone(policy.config ?? {}));

function checkPrepared(policy: ExecutionPolicy, prepared: PreparedExecutionPolicy | undefined): PreparedExecutionPolicy | undefined {
  if (prepared === undefined) return undefined;
  if (typeof prepared !== 'object' || prepared === null || (prepared.dispose !== undefined && typeof prepared.dispose !== 'function')) {
    throw new ExecutionPolicyError(policy.provider, 'prepare returned an invalid result');
  }
  return prepared;
}

/** Resolves the policy's provider and runs its `prepare` for one agent launch. */
export async function prepareExecution(
  policy: ExecutionPolicy, launch: Omit<ExecutionPrepareContext, 'config'>,
): Promise<PreparedExecutionPolicy | undefined> {
  const provider = providerOf(policy);
  let prepared: PreparedExecutionPolicy | undefined;
  try {
    prepared = await provider.prepare?.({
      ...launch, env: Object.freeze({ ...launch.env }), additionalDirectories: Object.freeze([...launch.additionalDirectories]), config: configOf(policy),
    });
  } catch (error) {
    throw new ExecutionPolicyError(policy.provider, `prepare failed: ${reasonOf(error)}`);
  }
  return checkPrepared(policy, prepared);
}

/** Runs the provider's `dispose`, sync or async. Never throws. */
export function disposeExecution(prepared: PreparedExecutionPolicy | undefined): void {
  void (async () => { await prepared?.dispose?.(); })().catch((error: unknown) => {
    console.warn(`[hsq] an execution provider's dispose failed: ${reasonOf(error)}`);
  });
}

const isText = (value: unknown): value is string => typeof value === 'string' && !value.includes('\0');

function isWrappedCommand(value: unknown): value is WrappedCommand {
  if (typeof value !== 'object' || value === null) return false;
  const { file, argv, env } = value as Partial<Record<keyof WrappedCommand, unknown>>;
  if (!isText(file) || file.length === 0 || !Array.isArray(argv) || !argv.every(isText)) return false;
  return env === undefined || (typeof env === 'object' && env !== null && !Array.isArray(env) && Object.values(env).every(isText));
}

/** The `wrap` of a policy-bound task's spawn scope. The provider is looked up at each spawn. */
export function executionWrap(runId: string, policy: ExecutionPolicy, launch?: ExecutionLaunch): NonNullable<SpawnScope['wrap']> {
  return (file, args, context) => {
    const provider = providerOf(policy);
    let wrapped: unknown;
    try {
      wrapped = provider.wrap(file, Object.freeze([...args]), {
        ...context, ...launch, env: Object.freeze({ ...context.env }), runId, config: configOf(policy),
      });
    } catch (error) {
      throw new ExecutionPolicyError(policy.provider, `wrap failed: ${reasonOf(error)}`);
    }
    if (!isWrappedCommand(wrapped)) {
      // An async `wrap` returns a promise: consume its rejection, so it cannot end the process.
      void Promise.resolve(wrapped).catch(() => undefined);
      throw new ExecutionPolicyError(policy.provider, 'wrap returned no valid command');
    }
    return wrapped;
  };
}

/** The scope of a policy-bound task whose processes cannot be owned: every use refuses. */
export function refusingScope(policy: ExecutionPolicy, reason: string): SpawnScope {
  const refuse = (): never => { throw new ExecutionPolicyError(policy.provider, reason); };
  return { command: refuse, started: refuse, wrap: refuse };
}
