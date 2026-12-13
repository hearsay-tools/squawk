import '../built-in-run-slots.testkit.ts';
import { sealTestRunners } from '../core/runner-registry.testkit.ts';
import { claudeRunner } from '../runners/claude/definition.ts';
sealTestRunners(claudeRunner);
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ServerHookDefinition } from '../core/server-hook-registry.ts';
import { createRunner } from '../core/runner-registry.ts';
import { testHome } from '../home/test-home.testkit.ts';
import { startServer } from './start-server.ts';

const failApp = vi.hoisted(() => ({ value: false }));
vi.mock('./server.ts', async importOriginal => {
  const actual = await importOriginal<typeof import('./server.ts')>();
  return {
    ...actual,
    createApp: (...args: Parameters<typeof actual.createApp>) => {
      if (failApp.value) throw new Error('app would not build');
      return actual.createApp(...args);
    },
  };
});

afterEach(() => { failApp.value = false; });

describe('startServer rollback before it serves', () => {
  it('a socket set reading the cockpit origin while collected sees none; a failed app closes the sets and its serve hooks', () => {
    failApp.value = true;
    const origins: Array<string | undefined> = [];
    const closeRoutes = vi.fn();
    const closeServe = vi.fn(async () => undefined);
    const hook: ServerHookDefinition = {
      id: 'host-plugin',
      onServeBoot: () => undefined,
      onServeClose: closeServe,
      upgradeRoutes: context => {
        origins.push(context.cockpitOrigin());
        return { routes: [], close: closeRoutes };
      },
    };
    expect(() => startServer({ home: testHome(), version: '0.0.0-test', createRunner, serverHooks: [hook] }, 0)).toThrow('app would not build');
    expect(origins).toEqual([undefined]);
    expect(closeRoutes).toHaveBeenCalledOnce();
    expect(closeServe).toHaveBeenCalledOnce();
  });
});
