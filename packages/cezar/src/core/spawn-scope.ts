/** What a task's process is started for. */
export type SpawnPurpose = 'agent-session' | 'agent-mcp' | 'worktree-setup' | 'worktree-teardown' | 'workflow-check' | 'preview';

export interface SpawnWrapContext {
  readonly cwd: string;
  /** The environment the process gets, before `WrappedCommand.env` is merged over it. */
  readonly env: Readonly<NodeJS.ProcessEnv>;
  readonly purpose: SpawnPurpose;
}

/** The command that runs the original one inside an execution policy. */
export interface WrappedCommand {
  readonly file: string;
  readonly argv: string[];
  /** Entries merged over the environment of the process. */
  readonly env?: Readonly<Record<string, string>>;
}

/** What a spawn site needs: the argv that runs a command inside the scope, and a report of the
 * process it started. `command` may throw; the caller then starts nothing. `cgroupDir` and
 * `jobName` let `spawnSessionLeader` nest a per-session container directly inside the worker's
 * container without double-wrapping (hearsay-tools/squawk#1345). `wrap` is present exactly when the
 * task has an execution policy (ADR 0090): a spawn site applies it first and places its result, so
 * the placement stays outside the wrapper. It throws to refuse the spawn. */
export interface SpawnScope {
  command(file: string, args: readonly string[]): [string, string[]];
  started(pid: number): void;
  cgroupDir?(): string | undefined;
  jobName?(): string | undefined;
  wrap?(file: string, args: readonly string[], context: SpawnWrapContext): WrappedCommand;
}

export interface ScopedCommand {
  file: string;
  argv: string[];
  env: NodeJS.ProcessEnv;
}

/** The command after the task's execution policy, before placement. */
export function policyCommand(scope: SpawnScope | undefined, file: string, args: readonly string[], context: SpawnWrapContext): ScopedCommand {
  const wrapped = scope?.wrap?.(file, args, context);
  if (!wrapped) return { file, argv: [...args], env: context.env };
  return { file: wrapped.file, argv: [...wrapped.argv], env: wrapped.env ? { ...context.env, ...wrapped.env } : context.env };
}

/** The command after the task's execution policy and the scope's placement around it. */
export function scopedCommand(scope: SpawnScope | undefined, file: string, args: readonly string[], context: SpawnWrapContext): ScopedCommand {
  const inner = policyCommand(scope, file, args, context);
  if (!scope) return inner;
  const [placed, argv] = scope.command(inner.file, inner.argv);
  return { file: placed, argv, env: inner.env };
}

/** Private to the two spawn sites. SpawnScope is also a plugin type: do not extend it.
 * A shallow scope copy keeps the generation-bound started callback. */
type StartEvidence = { starting(): (pid?: number) => void };
const evidence = new WeakMap<SpawnScope['started'], StartEvidence>();
export function bindStartEvidence(scope: SpawnScope, hooks: StartEvidence): void {
  evidence.set(scope.started, hooks);
}

/** Publish intent before spawn. Only a synchronous throw or an error without a PID
 * proves no process started. Keep the intent on any uncertain or interrupted path. */
export function spawnWithEvidence<T extends import('node:child_process').ChildProcess>(scope: SpawnScope | undefined, launch: () => T) {
  const finish = scope && evidence.get(scope.started)?.starting();
  let child: T;
  try { child = launch(); } catch (error) {
    finish?.();
    throw error;
  }
  if (finish && child.pid === undefined) child.once('error', () => {
    if (child.pid === undefined) finish();
  });
  return { child, started(pid: number) {
    finish?.(pid);
    scope?.started(pid);
  } };
}
