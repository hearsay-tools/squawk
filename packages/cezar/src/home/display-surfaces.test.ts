import { BUILT_IN_RUNNER_IDS } from '../core/built-in-runner-ids.testkit.ts';
import '../core/register-all-runners.testkit.ts';
import { afterEach, expect, it, vi } from 'vitest';
import { productIdentity } from './identity.ts';
import { printServeBanner, warnServeBind } from '../serve-boot.ts';
import { BUILD_HINT_HTML } from '../server/static-ui.ts';
import { runWorkerCommand } from '../features/workers/cli.ts';
import { runMessageCommand } from '../features/conversations/cli.ts';
import { taskHelp } from '../task-cli/cli.ts';
import { detectEnvironment } from '../core/backend-detect.ts';
import { checkoutRoot, discoverCockpit } from '../task-cli/discovery.ts';
// DetectEnvironment reports a row for every runner.

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

it('uses the same identity in serve banners, subcommand help and the missing-build title', async () => {
  const name = productIdentity().displayName;
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  printServeBanner('1.2.3', '/repo/cezar', null, [], 'http://localhost:4321');
  expect(log.mock.calls[0]).toEqual([`\n  ${name} v1.2.3 — /repo/cezar`]);
  warnServeBind('0.0.0.0', 4321);
  expect(log.mock.calls.at(-1)?.[0]).toContain(`— ${name} has no built-in auth.`);
  expect(/<title>([^<]*)<\/title>/.exec(BUILD_HINT_HTML)?.[1]).toContain(name);
  await runWorkerCommand(['--help'], {});
  expect(log.mock.calls.at(-1)?.[0]).toContain(`${name} worker — manage owned coding workers`);
  await runMessageCommand(['--help'], {});
  expect(log.mock.calls.at(-1)?.[0]).toContain(`${name} message — task conversations`);
  expect(taskHelp()).toContain(`${name} task — start, watch and steer cockpit tasks`);
});

it('uses the preferred dry-run setting name for every agent', async () => {
  vi.stubEnv('HSQ_DRY_RUN', '1');
  vi.stubEnv('CEZ_DRY_RUN', undefined);
  // An explicit bin override outranks the Codex and OpenCode mocks, so it must not leak in.
  vi.stubEnv('HSQ_CODEX_BIN', undefined);
  vi.stubEnv('HSQ_OPENCODE_BIN', undefined);
  const checks = await detectEnvironment();
  expect(checks.filter(check => !['gh', 'git'].includes(check.name)).map(check => check.version))
    .toEqual(Array(BUILT_IN_RUNNER_IDS.length).fill('mock (HSQ_DRY_RUN=1)'));
});

it('uses the preferred command in the missing cockpit hint', async () => {
  const root = await checkoutRoot('/tmp');
  await expect(discoverCockpit({ repoDir: '/tmp', ports: [] })).rejects.toMatchObject({
    body: { hint: `start the cockpit in ${root} with: hsq` },
  });
});
