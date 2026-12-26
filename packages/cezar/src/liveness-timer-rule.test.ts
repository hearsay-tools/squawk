import { askRequestedRead, runSearchFields } from './lint/owner-reader-rules.ts';
import { expect, it } from 'vitest';
import { livenessTimer } from './lint/owner-process-rules.ts';
import { ownerExceptions } from './lint/owner-rule.testkit.ts';

ownerExceptions(livenessTimer);
it('scopes the liveness rule to production run modules outside the owners', () => {
  for (const file of ['run/probe.ts', 'run/nested/probe.ts', 'run.ts']) expect(livenessTimer.applies(`packages/cezar/src/workflows/${file}`)).toBe(true);
  for (const file of ['run/liveness-timers.ts', 'run/probe.test.ts', 'run/probe.testkit.ts', 'probe.ts']) expect(livenessTimer.applies(`packages/cezar/src/workflows/${file}`)).toBe(false);
});

it('extends web search to TSX but keeps ask readers TS-only', () => {
  expect(askRequestedRead.applies('packages/web/src/fixture.ts')).toBe(true);
  expect(runSearchFields.applies('packages/web/src/fixture.ts')).toBe(true);
  expect(askRequestedRead.applies('packages/web/src/fixture.tsx')).toBe(false);
  expect(runSearchFields.applies('packages/web/src/fixture.tsx')).toBe(true);
});
