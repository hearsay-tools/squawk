import './core-boot.testkit.ts';
import { expect, it, vi } from 'vitest';

async function freshCliBoot(command?: string): Promise<void> {
  vi.resetModules();
  // Exercise the real worker runtime predicate, not its handler or any other feature.
  if (command === 'worker') await import('./features/workers/boot.testkit.ts');
  await import('./cli-boot.testkit.ts');
}

// Runner definitions and removal/worker registries must be ready before command code executes.
const commands: Array<[string, string[]]> = [
  ...['serve', 'run', 'init', 'projects', 'server-install', 'server-deploy', 'server-uninstall',
    'discover', 'task'].map(command => [command, []] as [string, string[]]),
  ...[['spawn', '--runner', 'codex'], ['spawn', '--backend=codex'], ['--help'], []].map(args => ['worker', args] as [string, string[]]),
  ...['restore', 'import', 'ignore'].map(operation => ['backup', [operation, 'config.json']] as [string, string[]]),
  ['remote-settings', ['status']], ['backup', ['list']],
  ['backup', ['--at=2026-11-20T12:00:00Z', 'restore', 'config.json']],
  ['backup', ['--at', '2026-11-20T12:00:00Z', 'restore', 'agent-accounts.json']],
];
it.each(commands)('%s %j initializes process services before its handler', async (command, args) => {
  await freshCliBoot(command);
  const slots = await import('./runs/removal-slots.ts');
  const runners = await import('./core/runner-registry.ts');
  const { BUILT_IN_RUNNER_IDS } = await import('./core/built-in-runner-ids.testkit.ts');
  const calls: string[] = [];
  const check = (handler: string) => {
    calls.push(handler);
    expect(slots.runSlotsSealed()).toBe(true);
    expect(runners.registeredRunners().map(runner => runner.id)).toEqual([...BUILT_IN_RUNNER_IDS]);
  };
  if (['discover', 'task', 'worker', 'backup', 'remote-settings'].includes(command)) {
    const modules: Record<string, [string, string]> = {
      // Mock the handler so the shipped shell forwarder runs before the registry checks.
      discover: ['./discovery/cli.ts', 'runDiscoverCommand'], task: ['./task-cli/cli.ts', 'runTaskCommand'],
      'remote-settings': ['./remote-settings-cli.ts', 'runRemoteSettingsCommand'],
      worker: ['./features/workers/cli.ts', 'runWorkerCommand'], backup: ['./workspace/backup-cli.ts', 'runBackupCommand'],
    };
    const [path, name] = modules[command]!;
    const handler = async () => { check(command); return 0; };
    vi.doMock(path, () => ({ [name]: handler }));
    const { runSubcommand } = await import('./subcommands.ts');
    expect(await runSubcommand([command, ...args], {})).toBe(0);
    vi.doUnmock(path);
  } else {
    const { defaultCliDeps, main } = await import('./cli-dispatch.ts');
    await main({ ...defaultCliDeps,
      process: { argv: ['/bin/node', '/bin/hsq', command], env: {}, cwd: () => '/work', exitCode: undefined } as typeof defaultCliDeps.process,
      console: { log: vi.fn(), error: vi.fn() } as unknown as typeof defaultCliDeps.console, readOwnVersion: () => '0',
      resolveCliHome: () => ({}) as never, prepareOperatorHome: home => home,
      runSubcommand: async () => undefined, getRepoInfo: async () => null,
      serveCommand: async () => check('serve'),
      runCommand: async () => check('run'),
      initCommand: async () => check('init'),
      serverCommand: async mode => check(`server-${mode}`),
      runProjectsCommand: async () => { check('projects'); return 0; },
    });
  }
  expect(calls).toEqual([command]);
  expect((await import('./core/cli-registry.ts')).hasCliCommand('job')).toBe(false);
});

it.each([
  ['backup', '--help'], ['backup', '-h'],
  ['remote-settings', '--help'], ['remote-settings', '-h'], ['remote-settings', 'help'],
])('%s %s skips operator Home preparation and runner registration', async (command, flag) => {
  await freshCliBoot();
  const { runSubcommand } = await import('./subcommands.ts');
  const { knownRunnerIds } = await import('./core/runner-registry.ts');
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  try {
    expect(await runSubcommand([command!, flag!], {}, () => { throw new Error('Unexpected Home preparation'); })).toBe(0);
    expect(knownRunnerIds()).toEqual([]);
  } finally { log.mockRestore(); }
});

it('built-in registration leaves sealing to the boot boundary', async () => {
  vi.resetModules();
  await import('./cli-boot.testkit.ts');
  const builtIn = await import('./built-in-run-slots.ts');
  const slots = await import('./runs/removal-slots.ts');
  builtIn.registerBuiltInRunSlots();
  expect(slots.runSlotsSealed()).toBe(false);
  builtIn.sealBuiltInRunSlots();
  builtIn.registerBuiltInRunSlots();
  builtIn.sealBuiltInRunSlots();
  expect(slots.runSlotsSealed()).toBe(true);
});
