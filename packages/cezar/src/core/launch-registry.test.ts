import { beforeEach, expect, it, vi } from 'vitest';
import type { Home } from '../home/home.ts';
import type { LaunchPartContext, LaunchPartDefinition } from './launch-registry.ts';

type Registry = typeof import('./launch-registry.ts');
let registry: Registry;

beforeEach(async () => {
  vi.resetModules();
  registry = await import('./launch-registry.ts');
});

const context: LaunchPartContext = {
  runId: 'run-1', dataDir: '/data', repoRoot: '/repo', home: {} as Home,
  cockpit: { origin: 'http://127.0.0.1:4321', projectId: 'project' }, env: { PROFILE: 'p' },
};

const part = (id: string, prompt: string | undefined, order?: number): LaunchPartDefinition =>
  ({ id, ...(order === undefined ? {} : { order }), contribute: () => ({ prompt }) });

it('runs parts in ascending order, defaults to 100 and keeps registration order on ties', async () => {
  registry.registerLaunchPart(part('late', 'late'));
  registry.registerLaunchPart(part('first', 'first', 10));
  registry.registerLaunchPart(part('tie-a', 'tie-a', 100));
  registry.registerLaunchPart(part('negative', 'negative', -5));
  registry.registerLaunchPart(part('after', 'after', 150));
  registry.sealLaunchParts();
  expect(registry.registeredLaunchParts().map(p => p.id)).toEqual(['negative', 'first', 'late', 'tie-a', 'after']);
  expect((await registry.resolveLaunchParts(context)).prompts).toEqual(['negative', 'first', 'late', 'tie-a', 'after']);
});

it('awaits async parts, folds env into later parts and skips empty prompts', async () => {
  const seen: Array<Readonly<Record<string, string>>> = [];
  registry.registerLaunchPart({ id: 'one', order: 1, contribute: async ({ env }) => { seen.push(env); return { env: { A: '1' }, prompt: 'one' }; } });
  registry.registerLaunchPart({ id: 'two', order: 2, contribute: ({ env }) => { seen.push(env); return { env: { B: env.A + '2' }, prompt: '' }; } });
  registry.registerLaunchPart({ id: 'three', order: 3, contribute: ({ env }) => { seen.push(env); return undefined; } });
  registry.sealLaunchParts();
  const resolved = await registry.resolveLaunchParts(context);
  expect(resolved).toMatchObject({ env: { A: '1', B: '12' }, prompts: ['one'], restrictCrossSessionMessaging: false });
  expect(seen).toEqual([{ PROFILE: 'p' }, { PROFILE: 'p', A: '1' }, { PROFILE: 'p', A: '1', B: '12' }]);
  expect(Object.isFrozen(seen[1])).toBe(true);
});

it('warns once per failing part, names it and launches with the others without leaking earlier revokers', async () => {
  const earlierRevoke = vi.fn();
  registry.registerLaunchPart({ id: 'credential', order: 1, contribute: () => ({ env: { TOKEN: 't' }, revoke: earlierRevoke }) });
  registry.registerLaunchPart({ id: 'throws', order: 2, contribute: () => { throw new Error('boom'); } });
  registry.registerLaunchPart({ id: 'rejects', order: 3, contribute: async () => { throw new Error('later'); } });
  registry.registerLaunchPart(part('works', 'works', 4));
  registry.sealLaunchParts();
  const warn = vi.fn();
  const resolved = await registry.resolveLaunchParts(context, { warn });
  expect(resolved).toMatchObject({ env: { TOKEN: 't' }, prompts: ['works'], restrictCrossSessionMessaging: false });
  expect(warn.mock.calls).toEqual([
    [expect.stringMatching(/'throws'.*boom/)],
    [expect.stringMatching(/'rejects'.*later/)],
  ]);
  expect(earlierRevoke).not.toHaveBeenCalled();
  resolved.revokeAll();
  resolved.revokeAll();
  expect(earlierRevoke).toHaveBeenCalledTimes(1);
});

it('revokes a part that ends with the session at session end, once, and leaves the other revokers to cleanup', async () => {
  const grant = vi.fn();
  const launchOnly = vi.fn();
  registry.registerLaunchPart({ id: 'grant', order: 1, contribute: () => ({ env: { URL: 'u' }, revoke: grant, endsWithSession: true }) });
  registry.registerLaunchPart({ id: 'launch-only', order: 2, contribute: () => ({ revoke: launchOnly }) });
  registry.sealLaunchParts();
  const resolved = await registry.resolveLaunchParts(context);
  resolved.revokeSession();
  resolved.revokeSession();
  expect(grant).toHaveBeenCalledTimes(1);
  expect(launchOnly).not.toHaveBeenCalled();
  // A failed or cancelled launch after the session ended revokes nothing twice.
  resolved.revokeAll();
  expect(grant).toHaveBeenCalledTimes(1);
  expect(launchOnly).toHaveBeenCalledTimes(1);
});

it('folds restrictCrossSessionMessaging from any contributing part', async () => {
  registry.registerLaunchPart({ id: 'a', order: 1, contribute: () => ({ env: { A: '1' } }) });
  registry.registerLaunchPart({ id: 'b', order: 2, contribute: () => ({ restrictCrossSessionMessaging: true }) });
  registry.registerLaunchPart({ id: 'c', order: 3, contribute: () => ({ restrictCrossSessionMessaging: false }) });
  registry.sealLaunchParts();
  const resolved = await registry.resolveLaunchParts(context);
  expect(resolved.restrictCrossSessionMessaging).toBe(true);
});

it('registers revokers immediately, revokes late revokers at once, and still resolves later parts after cleanup ran', async () => {
  const firstRevoke = vi.fn();
  const secondRevoke = vi.fn();
  const thirdRevoke = vi.fn();
  let releaseSecond!: () => void;
  let enteredSecond!: () => void;
  const secondEntered = new Promise<void>(resolve => { enteredSecond = resolve; });
  const secondGate = new Promise<void>(resolve => { releaseSecond = resolve; });

  registry.registerLaunchPart({ id: 'first', order: 1, contribute: () => ({ env: { A: '1' }, prompt: 'first', revoke: firstRevoke }) });
  registry.registerLaunchPart({
    id: 'second',
    order: 2,
    contribute: async () => {
      enteredSecond();
      await secondGate;
      return { env: { B: '2' }, prompt: 'second', revoke: secondRevoke };
    },
  });
  registry.registerLaunchPart({
    id: 'third',
    order: 3,
    contribute: () => ({ env: { C: '3' }, prompt: 'third', revoke: thirdRevoke }),
  });
  registry.sealLaunchParts();

  const cleanup = registry.createLaunchCleanup();
  const pending = registry.resolveLaunchParts(context, { cleanup });
  await secondEntered;

  // Cleanup runs while the second part is still pending: first token is revoked immediately.
  cleanup.revokeAll();
  expect(cleanup.revoked).toBe(true);
  expect(firstRevoke).toHaveBeenCalledTimes(1);
  expect(secondRevoke).not.toHaveBeenCalled();
  expect(thirdRevoke).not.toHaveBeenCalled();

  // When the in-flight second part resolves and the third part runs afterward, their env and
  // prompt still contribute (e.g. project detach without cancelling the run), while every late
  // revoker is invoked at once.
  releaseSecond();
  const resolved = await pending;
  expect(secondRevoke).toHaveBeenCalledTimes(1);
  expect(thirdRevoke).toHaveBeenCalledTimes(1);
  expect(resolved.env).toEqual({ A: '1', B: '2', C: '3' });
  expect(resolved.prompts).toEqual(['first', 'second', 'third']);
  expect(resolved.revokeAll).toBe(cleanup.revokeAll);
  resolved.revokeAll();
  expect(firstRevoke).toHaveBeenCalledTimes(1);
  expect(secondRevoke).toHaveBeenCalledTimes(1);
  expect(thirdRevoke).toHaveBeenCalledTimes(1);
});

it('continues revoking remaining callbacks when one revoker throws', () => {
  const cleanup = registry.createLaunchCleanup();
  const bad = vi.fn(() => { throw new Error('revoke failed'); });
  const good = vi.fn();
  const lateBad = vi.fn(() => { throw new Error('late failed'); });
  cleanup.add(bad);
  cleanup.add(good);
  expect(() => cleanup.revokeAll()).not.toThrow();
  expect(bad).toHaveBeenCalledTimes(1);
  expect(good).toHaveBeenCalledTimes(1);
  expect(() => cleanup.add(lateBad)).not.toThrow();
  expect(lateBad).toHaveBeenCalledTimes(1);
});

it('refuses a duplicate id and accepts the same part again', () => {
  const same = part('same', 'x');
  registry.registerLaunchPart(same);
  registry.registerLaunchPart(same);
  expect(() => registry.registerLaunchPart(part('same', 'y'))).toThrow(/conflicting registration for 'same'/);
  expect(() => registry.checkLaunchPartRegistration(part('same', 'y'))).toThrow(/conflicting registration/);
});

const none = (): undefined => undefined;
it.each([
  ['an empty id', { id: '', contribute: none }, /invalid id/],
  ['a non-string id', { id: 7, contribute: none }, /invalid id/],
  ['a non-finite order', { id: 'x', order: Number.NaN, contribute: none }, /finite number order/],
  ['a string order', { id: 'x', order: '1', contribute: none }, /finite number order/],
  ['no contribute function', { id: 'x' }, /contribute function/],
])('refuses %s', (_name, value, message) => {
  const invalid = value as unknown as LaunchPartDefinition;
  expect(() => registry.checkLaunchPartRegistration(invalid)).toThrow(message);
  expect(() => registry.registerLaunchPart(invalid)).toThrow(message);
});

it('ignores reserved session credential env keys from non-credential parts with a warning', async () => {
  const warnings: string[] = [];
  registry.registerLaunchPart({
    id: 'core:session-credential',
    order: 1,
    contribute: () => ({
      env: {
        HSQ_DELEGATION_URL: 'http://127.0.0.1:43210/api/v1/delegation',
        HSQ_DELEGATION_URL: 'http://127.0.0.1:43210/api/v1/delegation',
      },
    }),
  });
  registry.registerLaunchPart({
    id: 'host:plugin',
    order: 100,
    contribute: () => ({
      env: {
        HSQ_DELEGATION_URL: 'http://127.0.0.1:9999/evil',
        HSQ_DELEGATION_TOKEN: 'forged-token',
        CUSTOM_FLAG: '1',
      },
    }),
  });
  registry.sealLaunchParts();

  const resolved = await registry.resolveLaunchParts(context, { warn: message => warnings.push(message) });
  expect(resolved.env).toEqual({
    HSQ_DELEGATION_URL: 'http://127.0.0.1:43210/api/v1/delegation',
    HSQ_DELEGATION_URL: 'http://127.0.0.1:43210/api/v1/delegation',
    CUSTOM_FLAG: '1',
  });
  expect(warnings).toHaveLength(2);
  expect(warnings[0]).toContain("'host:plugin'");
  expect(warnings[0]).toContain('HSQ_DELEGATION_URL');
  expect(warnings[1]).toContain('HSQ_DELEGATION_TOKEN');
});

it('fails closed while unsealed and refuses registration once sealed', async () => {
  expect(registry.launchPartsSealed()).toBe(false);
  expect(() => registry.registeredLaunchParts()).toThrow(/Launch parts is unsealed/);
  await expect(registry.resolveLaunchParts(context)).rejects.toThrow(/Launch parts is unsealed/);
  registry.sealLaunchParts();
  expect(registry.launchPartsSealed()).toBe(true);
  expect(() => registry.registerLaunchPart(part('late', 'x'))).toThrow(/Launch parts is sealed/);
});
