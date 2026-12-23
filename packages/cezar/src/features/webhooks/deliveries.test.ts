import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { recordDeliveries } from './deliveries.testkit.ts';

/** What endpoints received before Webhooks moved onto the plugin entries, recorded at 1dda804afd2. */
const recorded = JSON.parse(readFileSync(new URL('./deliveries.fixture.json', import.meta.url), 'utf8')) as Record<string, unknown>;

beforeEach(() => { vi.stubEnv('HSQ_DRY_RUN', '0'); });
afterEach(() => { vi.unstubAllEnvs(); });

// Each recording waits one second for the first retry.
it.each(['list', 'single'] as const)('sends the recorded URLs, headers, bodies and order for the saved %s form', async form => {
  const actual = await recordDeliveries(form);
  expect(actual).toEqual(recorded[form]);
  // The order of the fields too.
  expect(JSON.stringify(actual)).toBe(JSON.stringify(recorded[form]));
});
