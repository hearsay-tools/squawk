import '../built-in-run-slots.testkit.ts';
import '../built-in-wait-kinds.testkit.ts';
import { existsSync } from 'node:fs';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { pluginMarketplaceResponseSchema } from '@open-mercato/cezar-contract/plugin-marketplace';
import { createRunner } from '../core/runner-registry.ts';
import { sealTestRunners } from '../core/runner-registry.testkit.ts';
import { testHome } from '../home/test-home.testkit.ts';
import { claudeRunner } from '../runners/claude/definition.ts';
import { startServer } from '../server/start-server.ts';
import { RegistryFixture } from './discovery/registry-fixture.testkit.ts';

sealTestRunners(claudeRunner);

let registries: RegistryFixture;
beforeEach(async () => {
  registries = await new RegistryFixture().start();
  vi.stubEnv('HSQ_DRY_RUN', '1');
});
afterEach(async () => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  await registries.stop();
});

/**
 * Zero network calls at boot (spec 2026-12-25-plugin-marketplace § Structural checks). The guard
 * records each `fetch` that leaves this machine and answers it from the fixture; a connection that
 * goes around `fetch` fails the test in the shared outbound guard (`test-outbound-guard.testkit.ts`).
 */
it('the server asks no registry before the first marketplace request', async () => {
  const outside: string[] = [];
  const hosts: Record<string, string> = {
    'registry.npmjs.org': registries.endpoints.npm, 'api.github.com': registries.endpoints.githubApi, 'raw.githubusercontent.com': registries.endpoints.githubRaw,
  };
  const realFetch = globalThis.fetch;
  vi.stubGlobal('fetch', (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.hostname === '127.0.0.1') return realFetch(input, init);
    outside.push(url.hostname);
    const fixture = hosts[url.hostname];
    if (fixture === undefined) throw new Error(`no fixture for ${url.hostname}`);
    return realFetch(`${fixture}${url.pathname}${url.search}`, init);
  });

  const home = testHome();
  const cacheFile = join(home.cache, 'plugin-marketplace.db');
  const server = startServer({ home, version: '0.19.0', createRunner }, 0);
  try {
    if (!server.listening) await once(server, 'listening');
    const api = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1`;
    expect((await fetch(`${api}/health`)).status).toBe(200);
    expect(outside).toEqual([]);
    expect(existsSync(cacheFile)).toBe(false);

    const response = await fetch(`${api}/plugins/marketplace`);
    expect(pluginMarketplaceResponseSchema.parse(await response.json()).sources).toMatchObject({ npm: { state: 'ok' }, github: { state: 'ok' } });
    expect(outside.sort()).toEqual(['api.github.com', 'registry.npmjs.org']);
    expect(existsSync(cacheFile)).toBe(true);
  } finally {
    await server.shutdownForRestart();
  }
});
