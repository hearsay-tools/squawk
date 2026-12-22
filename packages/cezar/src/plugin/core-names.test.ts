import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import type { SquawkPlugin, SquawkPluginApi } from './api.ts';

/** Fresh process-wide registries, with boot, the product's setup and the kit over them. */
async function fresh() {
  vi.resetModules();
  const { bootRuntime } = await import('../boot.ts');
  const { runPluginSetup } = await import('./api.ts');
  const { createPluginTestHost } = await import('./test-kit.ts');
  const tools = await import('../ci-wait/tool-registry.ts');
  const cli = await import('../core/cli-registry.ts');
  const steps = await import('../workflows/step-kind-registry.ts');
  const waits = await import('../workflows/run/wait-kind-registry.ts');
  const launch = await import('../core/launch-registry.ts');
  const cards = await import('../core/card-kind-registry.ts');
  const obligations = await import('../core/completion-obligation-registry.ts');
  return {
    bootRuntime, runPluginSetup, createPluginTestHost,
    seal: [
      tools.sealAgentTools, cli.sealCliCommands, steps.sealStepKinds, waits.sealWaitKinds, launch.sealLaunchParts,
      cards.sealCardKinds, obligations.sealCompletionObligations,
    ],
    names: {
      'agent tool': () => tools.agentToolNames(),
      'CLI command': () => cli.registeredCliCommands().map(({ name }) => name),
      'step kind': () => steps.registeredStepKinds().map(({ kind }) => kind),
      'wait kind': () => waits.registeredWaitKinds().map(({ kind }) => kind),
      'wait request kind': () => waits.registeredWaitKinds().flatMap(({ requestKinds }) => requestKinds),
      'launch part': () => launch.registeredLaunchParts().map(({ id }) => id),
      'card kind': () => cards.registeredCardKinds().map(({ kind }) => kind),
      'completion obligation': () => obligations.registeredCompletionObligations().map(({ id }) => id),
    },
  };
}
type Family = keyof Awaited<ReturnType<typeof fresh>>['names'];

/** The smallest definition per registry that reaches the comparison of its name. */
const claims: Record<Family, (api: SquawkPluginApi, name: string) => void> = {
  'agent tool': (api, name) => api.registerAgentTool({ name } as never),
  'CLI command': (api, name) => api.registerCliCommand({ name } as never),
  'step kind': (api, name) => api.registerStepKind({ kind: name } as never),
  'wait kind': (api, name) => api.registerWaitKind({ kind: name, requestKinds: [] } as never),
  'wait request kind': (api, name) => api.registerWaitKind({ kind: 'own-wait', requestKinds: [name] } as never),
  'launch part': (api, name) => api.registerLaunchPart({ id: name, contribute: () => undefined }),
  'card kind': (api, name) => api.registerCardKind({
    kind: name, authority: 'supervisor', defaultBlocking: false, defaultNotify: 'while-open',
    inputSchema: z.object({}), submitSchema: z.object({}), describeUi: () => ({}), execute: async () => ({}),
  } as never),
  'completion obligation': (api, name) => api.registerCompletionObligation({ id: name, order: 1, evaluate: () => undefined }),
};
const families = Object.keys(claims) as Family[];

async function refusal(setup: Promise<unknown>): Promise<string> {
  try { await setup; } catch (error) { return error instanceof Error ? `${error.name}: ${error.message}` : String(error); }
  throw new Error('The setup was accepted.');
}

let empty = '';
beforeAll(() => { empty = mkdtempSync(join(tmpdir(), 'hsq-core-names-')); });
afterAll(() => { rmSync(empty, { recursive: true, force: true }); });

describe('the kit refuses every name core registers, with the product\'s error', () => {
  let booted: Awaited<ReturnType<typeof fresh>>;
  // Core alone: no bundled runner and no bundled feature, which register through the plugin API.
  beforeAll(async () => {
    booted = await fresh();
    await booted.bootRuntime({ bundledRunnersDir: empty, bundledFeaturesDir: empty });
  });

  it.each(families)('%s', async family => {
    const names = booted.names[family]();
    expect(names.length).toBeGreaterThan(0);
    for (const name of names) {
      const setup: SquawkPlugin = api => claims[family](api, name);
      const product = await refusal(booted.runPluginSetup(setup));
      expect(product).toMatch(/conflicting (?:registration for|request kind) '/);
      expect(product).toContain(`'${name}'`);
      expect(await refusal(booted.createPluginTestHost(setup))).toBe(product);
    }
  });

  it('and core fills no other registry a plugin can take a name in', async () => {
    const others = await Promise.all([
      import('../core/runner-registry.ts').then(module => module.registeredRunners()),
      import('../core/http-route-registry.ts').then(module => module.registeredHttpRoutes()),
      import('../core/live-topic-registry.ts').then(module => module.registeredLiveTopics()),
      import('../core/server-hook-registry.ts').then(module => module.registeredServerHooks()),
      import('../core/capability-registry.ts').then(module => module.registeredCapabilities()),
      import('../core/forge-registry.ts').then(module => module.registeredForges()),
      import('../core/task-spawn-registry.ts').then(module => module.registeredTaskSpawnGates()),
      import('../core/activity-requests-registry.ts').then(module => module.registeredActivityRequestReaders()),
      import('../core/session-route-registry.ts').then(module => module.registeredSessionRoutes()),
      import('../core/family-reconcile-registry.ts').then(module => module.registeredFamilyReconcileParticipants()),
    ]);
    expect(others.flat()).toEqual([]);
  });
});

describe('the core names in a process that has not booted', () => {
  it.each(families)('%s: the kit accepts an own name, and leaves the live registry empty and open', async family => {
    const env = await fresh();
    const own: SquawkPlugin = api => claims[family](api, 'own-name');
    await (await env.createPluginTestHost(own)).close();
    // Still open: the product accepts the same plugin now, and nothing but its entry is live.
    await env.runPluginSetup(own);
    for (const seal of env.seal) seal();
    expect(env.names[family]()).toEqual(['own-name']);
    // A wait kind and its request kinds share one registry row.
    const untouched = families.filter(name => name !== family && !(family.startsWith('wait') && name.startsWith('wait')));
    expect(untouched.flatMap(name => env.names[name]())).toEqual([]);
  });

  it('are refused before boot, and boot still works after the kit and after a failed beforeSeal hook', async () => {
    const env = await fresh();
    const takesTimer: SquawkPlugin = api => claims['wait request kind'](api, 'timer');
    const before = await refusal(env.createPluginTestHost(takesTimer));
    expect(before).toContain("conflicting request kind 'timer'");
    const core = { bundledRunnersDir: empty, bundledFeaturesDir: empty };
    await expect(env.bootRuntime({ ...core, beforeSeal: () => { throw new Error('hook failed'); } })).rejects.toThrow('hook failed');
    expect(await refusal(env.createPluginTestHost(takesTimer))).toBe(before);
    await env.bootRuntime(core);
    expect(env.names['step kind']()).toEqual(['agent', 'check']);
    expect(await refusal(env.runPluginSetup(takesTimer))).toBe(before);
  });
});
