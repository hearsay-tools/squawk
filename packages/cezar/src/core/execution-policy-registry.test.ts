import { describe, expect, it, vi } from 'vitest';
import type { ExecutionPrepareContext, ExecutionProviderDefinition, ExecutionWrapContext } from './execution-policy-registry.ts';
import type { SpawnWrapContext, WrappedCommand } from './spawn-scope.ts';

async function fresh(...definitions: ExecutionProviderDefinition[]) {
  vi.resetModules();
  const registry = await import('./execution-policy-registry.ts');
  for (const definition of definitions) registry.registerExecutionProvider(definition);
  return registry;
}

const passThrough = (file: string, args: readonly string[]): WrappedCommand => ({ file: '/bin/box', argv: ['--', file, ...args] });
const box = (patch: Partial<ExecutionProviderDefinition> = {}): ExecutionProviderDefinition => ({ id: 'box', wrap: passThrough, ...patch });
const spawnContext = (patch: Partial<SpawnWrapContext> = {}): SpawnWrapContext => ({ cwd: '/work', env: { A: '1' }, purpose: 'workflow-check', ...patch });
const launch = { runId: 'run-1', repoRoot: '/repo', runner: 'claude', cwd: '/work', env: { A: '1' }, additionalDirectories: ['/extra'] };
const policy = { provider: 'box', config: { network: { allow: ['a'] } } };
const refused = (reason: string) => `Execution policy 'box' refused to start the process: ${reason}`;

describe('execution provider registration', () => {
  it('throws on read until sealed, and on registration after the seal', async () => {
    const registry = await fresh(box());
    expect(registry.executionProvidersSealed()).toBe(false);
    expect(() => registry.hasExecutionProvider('box')).toThrow(/Execution providers/);
    await expect(registry.prepareExecution(policy, launch)).rejects.toThrow(/Execution providers/);
    expect(() => registry.executionWrap('run-1', policy)('a', [], spawnContext())).toThrow(/Execution providers/);
    registry.sealExecutionProviders();
    expect(registry.executionProvidersSealed()).toBe(true);
    expect(registry.hasExecutionProvider('box')).toBe(true);
    expect(registry.hasExecutionProvider('other')).toBe(false);
    expect(() => registry.registerExecutionProvider(box({ id: 'late' }))).toThrow();
  });

  it.each([
    ['an empty id', { id: '' }, /invalid id/],
    ['an id with outer spaces', { id: ' box' }, /invalid id/],
    ['an id over 64 characters', { id: 'x'.repeat(65) }, /invalid id/],
    ['an id with a control character', { id: 'bo\u0007x' }, /invalid id/],
    ['an id with a line separator', { id: 'bo\u2028x' }, /invalid id/],
    ['a label that is no string', { label: 1 as never }, /label/],
    ['a prepare that is no function', { prepare: {} as never }, /prepare/],
    ['no wrap function', { wrap: undefined as never }, /wrap function/],
  ])('refuses %s, and the dry check gives the same error', async (_name, patch, error) => {
    const registry = await fresh();
    expect(() => registry.checkExecutionProviderRegistration(box(patch))).toThrow(error);
    expect(() => registry.registerExecutionProvider(box(patch))).toThrow(error);
    registry.sealExecutionProviders();
  });

  it('refuses a second provider with the same id', async () => {
    const registry = await fresh(box());
    expect(() => registry.checkExecutionProviderRegistration(box())).toThrow(/box/);
    expect(() => registry.registerExecutionProvider(box())).toThrow(/box/);
  });
});

describe('prepareExecution', () => {
  it('gives the provider the launch facts and frozen copies, and returns its result', async () => {
    let seen: ExecutionPrepareContext | undefined;
    const prepared = { state: { overlay: '/tmp/o' } };
    const registry = await fresh(box({ prepare: async context => { seen = context; return prepared; } }));
    registry.sealExecutionProviders();
    expect(await registry.prepareExecution(policy, launch)).toBe(prepared);
    expect(seen).toEqual({ ...launch, config: policy.config, signal: expect.any(AbortSignal) });
    for (const value of [seen!.env, seen!.additionalDirectories, seen!.config, seen!.config.network]) expect(Object.isFrozen(value)).toBe(true);
    expect(Object.isFrozen(policy.config.network)).toBe(false);
    expect(Object.isFrozen(launch.env)).toBe(false);
  });

  it('accepts a provider without prepare, and a prepare that returns nothing', async () => {
    const registry = await fresh(box(), box({ id: 'quiet', prepare: () => undefined }));
    registry.sealExecutionProviders();
    expect(await registry.prepareExecution(policy, launch)).toBeUndefined();
    expect(await registry.prepareExecution({ provider: 'quiet' }, launch)).toBeUndefined();
  });

  it.each<[string, NonNullable<ExecutionProviderDefinition['prepare']>, string]>([
    ['a throw', () => { throw new Error('no user namespaces'); }, 'prepare failed: no user namespaces'],
    ['a rejection', async () => { throw new Error('proxy is down'); }, 'prepare failed: proxy is down'],
    ['a thrown string', () => { throw 'plain'; }, 'prepare failed: plain'],
    ['a result that is no object', () => 'ready' as never, 'prepare returned an invalid result'],
    ['null', () => null as never, 'prepare returned an invalid result'],
    ['a dispose that is no function', () => ({ dispose: 1 }) as never, 'prepare returned an invalid result'],
  ])('refuses the launch on %s', async (_name, prepare, reason) => {
    const registry = await fresh(box({ prepare }));
    registry.sealExecutionProviders();
    const failure = await registry.prepareExecution(policy, launch).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(registry.ExecutionPolicyError);
    expect((failure as Error).message).toBe(refused(reason));
  });

  it('refuses the launch when no plugin registers the provider', async () => {
    const registry = await fresh();
    registry.sealExecutionProviders();
    await expect(registry.prepareExecution(policy, launch)).rejects.toThrow(refused('no loaded plugin registers this execution provider'));
  });

  it('aborts an in-flight prepare immediately and disposes a late result once', async () => {
    let resolveLate!: (value: { dispose: () => void }) => void;
    let seenSignal: AbortSignal | undefined;
    const dispose = vi.fn();
    const registry = await fresh(box({
      prepare: ({ signal }) => {
        seenSignal = signal;
        return new Promise(resolve => { resolveLate = resolve; });
      },
    }));
    registry.sealExecutionProviders();
    const controller = new AbortController();
    const pending = registry.prepareExecution(policy, launch, { signal: controller.signal });
    controller.abort();
    await expect(pending).rejects.toThrow(refused('prepare cancelled'));
    expect(seenSignal?.aborted).toBe(true);
    resolveLate({ dispose });
    await new Promise(resolve => { setImmediate(resolve); });
    expect(dispose).toHaveBeenCalledTimes(1);
  });

  it('refuses without calling prepare when the signal is already aborted', async () => {
    const prepare = vi.fn();
    const registry = await fresh(box({ prepare }));
    registry.sealExecutionProviders();
    const controller = new AbortController();
    controller.abort();
    await expect(registry.prepareExecution(policy, launch, { signal: controller.signal })).rejects.toThrow(refused('prepare cancelled'));
    expect(prepare).not.toHaveBeenCalled();
  });

  it('times out a stalled prepare, aborts its signal, and disposes a late result', async () => {
    let resolveLate!: (value: { dispose: () => void }) => void;
    let seenSignal: AbortSignal | undefined;
    const dispose = vi.fn();
    const registry = await fresh(box({
      prepare: ({ signal }) => {
        seenSignal = signal;
        return new Promise(resolve => { resolveLate = resolve; });
      },
    }));
    registry.sealExecutionProviders();
    await expect(registry.prepareExecution(policy, launch, { timeoutMs: 25 })).rejects.toThrow(refused('prepare timed out after 25ms'));
    expect(seenSignal?.aborted).toBe(true);
    resolveLate({ dispose });
    await new Promise(resolve => { setImmediate(resolve); });
    expect(dispose).toHaveBeenCalledTimes(1);
  });
});

describe('disposeExecution', () => {
  it('runs dispose, and reports a failure without throwing', async () => {
    const registry = await fresh();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const dispose = vi.fn();
    registry.disposeExecution({ dispose });
    expect(dispose).toHaveBeenCalledTimes(1);
    registry.disposeExecution(undefined);
    registry.disposeExecution({});
    registry.disposeExecution({ dispose: () => { throw new Error('sync'); } });
    registry.disposeExecution({ dispose: async () => { throw new Error('async'); } });
    await new Promise(resolve => { setImmediate(resolve); });
    expect(warn).toHaveBeenCalledTimes(2);
    expect(warn.mock.calls.flat().join('\n')).toMatch(/dispose failed: sync[\s\S]*dispose failed: async/);
    warn.mockRestore();
  });
});

describe('executionWrap', () => {
  it('gives the provider frozen copies and returns its command', async () => {
    let seen: { args: readonly string[]; context: ExecutionWrapContext } | undefined;
    const registry = await fresh(box({ wrap: (file, args, context) => { seen = { args, context }; return { ...passThrough(file, args), env: { BOXED: '1' } }; } }));
    registry.sealExecutionProviders();
    const context = spawnContext();
    expect(registry.executionWrap('run-1', policy)('npm', ['test'], context)).toEqual({ file: '/bin/box', argv: ['--', 'npm', 'test'], env: { BOXED: '1' } });
    expect(seen!.context).toEqual({ ...context, runId: 'run-1', config: policy.config });
    for (const value of [seen!.args, seen!.context.env, seen!.context.config]) expect(Object.isFrozen(value)).toBe(true);
    expect(Object.isFrozen(context.env)).toBe(false);
  });

  it('adds the facts and the prepared state of an agent launch', async () => {
    const wrap = vi.fn(passThrough);
    const registry = await fresh(box({ wrap }));
    registry.sealExecutionProviders();
    const prepared = { state: 7 };
    registry.executionWrap('run-1', policy, { runner: 'codex', additionalDirectories: ['/extra'], prepared })('codex', [], spawnContext({ purpose: 'agent-session' }));
    expect(wrap.mock.calls[0]).toEqual(['codex', [], expect.objectContaining({ purpose: 'agent-session', runner: 'codex', additionalDirectories: ['/extra'], prepared })]);
  });

  it.each<[string, ExecutionProviderDefinition['wrap'], string]>([
    ['a throw', () => { throw new Error('bad mount'); }, 'wrap failed: bad mount'],
    ['a promise', (async () => ({ file: 'box', argv: [] })) as never, 'wrap returned no valid command'],
    ['a rejected promise', (async () => { throw new Error('late'); }) as never, 'wrap returned no valid command'],
    ['nothing', () => undefined as never, 'wrap returned no valid command'],
    ['an empty file', () => ({ file: '', argv: [] }), 'wrap returned no valid command'],
    ['no argv', () => ({ file: 'box' }) as never, 'wrap returned no valid command'],
    ['an argument that is no string', () => ({ file: 'box', argv: [1] }) as never, 'wrap returned no valid command'],
    ['an argument with a NUL', () => ({ file: 'box', argv: ['a\0b'] }), 'wrap returned no valid command'],
    ['an env value that is no string', () => ({ file: 'box', argv: [], env: { A: undefined } }) as never, 'wrap returned no valid command'],
    ['an env list', () => ({ file: 'box', argv: [], env: ['A'] }) as never, 'wrap returned no valid command'],
  ])('refuses the spawn on %s', async (_name, wrap, reason) => {
    const registry = await fresh(box({ wrap }));
    registry.sealExecutionProviders();
    expect(() => registry.executionWrap('run-1', policy)('npm', [], spawnContext())).toThrow(new registry.ExecutionPolicyError('box', reason));
  });

  it('refuses the spawn when no plugin registers the provider', async () => {
    const registry = await fresh();
    registry.sealExecutionProviders();
    expect(() => registry.executionWrap('run-1', policy)('npm', [], spawnContext())).toThrow(refused('no loaded plugin registers this execution provider'));
  });
});

it('refuses every use of a refusing scope', async () => {
  const registry = await fresh();
  const scope = registry.refusingScope(policy, 'task x has no process scope');
  const message = refused('task x has no process scope');
  expect(() => scope.command('npm', [])).toThrow(message);
  expect(() => scope.started(1)).toThrow(message);
  expect(() => scope.wrap!('npm', [], spawnContext())).toThrow(message);
});
