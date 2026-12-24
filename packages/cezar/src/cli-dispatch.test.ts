import './features/automations/boot.testkit.ts';
import './features/preview/boot.testkit.ts';
import './features/conversations/boot.testkit.ts';
import './features/github/boot.testkit.ts';
import './features/pull-requests/boot.testkit.ts';
import './features/hosts/cli-command.testkit.ts';
import './features/jobs/jobs.testkit.ts';
import './features/mcp/cli-command.testkit.ts';
import './features/workers/boot.testkit.ts';
import './cli-boot.testkit.ts';
import { describe, expect, it, vi } from 'vitest';
import { cliNeedsRuntime, defaultCliDeps, main, type CliDeps } from './cli-dispatch.ts';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { savedWebhooksNotice } from '@open-mercato/cezar-contract/saved-webhooks-notice';
import { testHome } from './home/test-home.testkit.ts';
import { Home } from './home/home.ts';
import { mergeWriteWorkspaceConfig } from './workspace/config.ts';

function fixture(args: string[] = []) {
  const home = testHome();
  const processStub = { argv: ['/bin/node', '/bin/hsq', ...args], env: {}, cwd: vi.fn(() => '/work'), exitCode: undefined as number | undefined };
  const deps = {
    ...defaultCliDeps,
    process: processStub,
    console: { log: vi.fn(), error: vi.fn() },
    parseArgs: vi.fn(defaultCliDeps.parseArgs),
    operatorHomeEntry: vi.fn(defaultCliDeps.operatorHomeEntry),
    resolveCliHome: vi.fn(() => home),
    prepareOperatorHome: vi.fn(() => home),
    runSubcommand: vi.fn().mockResolvedValue(undefined),
    getRepoInfo: vi.fn().mockResolvedValue(null),
    runProjectsCommand: vi.fn().mockResolvedValue(0),
    readOwnVersion: vi.fn(() => '1.2.3'),
    serveCommand: vi.fn().mockResolvedValue(undefined),
    serverCommand: vi.fn().mockResolvedValue(undefined),
    runCommand: vi.fn().mockResolvedValue(undefined),
    initCommand: vi.fn(),
  };
  const run = () => main(deps as unknown as CliDeps);
  return { home, processStub, deps, run };
}

describe('main dispatch', () => {
  it('dispatches task subcommands before global flags without resolving Home', async () => {
    const f = fixture(['message', '--own-flag']);
    f.deps.runSubcommand.mockResolvedValue(0);
    await f.run();
    expect(f.processStub.exitCode).toBe(0);
    expect(f.deps.runSubcommand).toHaveBeenCalledWith(['message', '--own-flag'], f.processStub.env, expect.any(Function));
    expect(f.deps.parseArgs).not.toHaveBeenCalled();
    expect(f.deps.prepareOperatorHome).not.toHaveBeenCalled();
  });

  it('shares one lazy Home factory across task and ordinary dispatch', async () => {
    const f = fixture();
    f.deps.runSubcommand.mockImplementation(async (_args: string[], _env: unknown, home: () => Home) => {
      expect(home()).toBe(f.home);
      return undefined;
    });
    await f.run();
    expect(f.deps.resolveCliHome).toHaveBeenCalledExactlyOnceWith();
    expect(f.deps.prepareOperatorHome).toHaveBeenCalledExactlyOnceWith(f.home, undefined);
    expect(f.deps.serveCommand).toHaveBeenCalledWith(f.home, '/work', 4321, true, undefined);
  });

  it.each([['--help', 'hsq'], ['-h', 'hsq']] as const)('prints help for %s as %s before repo access or Home preparation', async (flag, name) => {
    const f = fixture([flag]);
    f.processStub.argv[1] = `/bin/${name}`;
    f.deps.resolveCliHome.mockImplementation(() => { throw new Error('No home directory'); });
    await f.run();
    const help = f.deps.console.log.mock.calls[0]![0];
    expect(help).toContain(`Squawk — local cockpit for AI agent tasks in your repo\n\nUsage:`);
    expect(help).toContain(`  ${name} run "<task>"          run a task headless in the terminal`);
    expect(help).toContain('      --no-workers');
    expect(help).toContain('      --no-messaging');
    expect(f.deps.getRepoInfo).not.toHaveBeenCalled();
    expect(f.deps.resolveCliHome).not.toHaveBeenCalled();
    expect(f.deps.prepareOperatorHome).not.toHaveBeenCalled();
    expect(f.processStub.exitCode).toBeUndefined();
    expect(f.deps.console.error).not.toHaveBeenCalled();
  });

  it('uses the current directory and shipped serve defaults without a positional command', async () => {
    const f = fixture();
    await f.run();
    expect(f.deps.getRepoInfo).toHaveBeenCalledWith('/work');
    expect(f.deps.prepareOperatorHome).toHaveBeenCalledWith(f.home, 'serve');
    expect(f.deps.serveCommand).toHaveBeenCalledExactlyOnceWith(f.home, '/work', 4321, true, undefined);
    expect(f.processStub.exitCode).toBeUndefined();
  });

  it('resolves the repo root before forwarding serve port, browser, and bind flags', async () => {
    const f = fixture(['--port', '5678', '--repo', '/requested/nested', '--no-open', '--bind-host', '::1', 'serve']);
    f.deps.getRepoInfo.mockResolvedValue({ root: '/requested' });
    await f.run();
    expect(f.deps.getRepoInfo).toHaveBeenCalledWith('/requested/nested');
    expect(f.deps.getRepoInfo).toHaveBeenCalledBefore(f.deps.serveCommand);
    expect(f.deps.prepareOperatorHome).toHaveBeenCalledWith(f.home, 'serve');
    expect(f.deps.serveCommand).toHaveBeenCalledWith(f.home, '/requested', 5678, false, '::1');
  });

  it('starts serve with no boot project when --no-project is passed without touching git', async () => {
    const f = fixture(['serve', '--no-project', '--no-open', '--port', '4399']);
    await f.run();
    expect(f.deps.getRepoInfo).not.toHaveBeenCalled();
    expect(f.deps.serveCommand).toHaveBeenCalledExactlyOnceWith(f.home, undefined, 4399, false, undefined);
    expect(f.processStub.exitCode).toBeUndefined();
  });

  it('accepts --no-project on the default serve invocation', async () => {
    const f = fixture(['--no-project']);
    await f.run();
    expect(f.deps.getRepoInfo).not.toHaveBeenCalled();
    expect(f.deps.serveCommand).toHaveBeenCalledExactlyOnceWith(f.home, undefined, 4321, true, undefined);
  });

  it('rejects --no-project combined with --repo or with a non-serve command', async () => {
    const withRepo = fixture(['serve', '--no-project', '--repo', '/some/repo']);
    await withRepo.run();
    expect(withRepo.processStub.exitCode).toBe(1);
    expect(withRepo.deps.serveCommand).not.toHaveBeenCalled();

    const withRun = fixture(['run', '--no-project', 'do something']);
    await withRun.run();
    expect(withRun.processStub.exitCode).toBe(1);
    expect(withRun.deps.runCommand).not.toHaveBeenCalled();
  });

  it('forwards --start-claim on serve and rejects invalid or non-serve usage', async () => {
    const ok = fixture(['serve', '--no-project', '--no-open', '--port', '0', '--bind-host', '127.0.0.1', '--start-claim', 'main-home-1']);
    await ok.run();
    expect(ok.processStub.exitCode).toBeUndefined();
    expect(ok.deps.serveCommand).toHaveBeenCalledExactlyOnceWith(ok.home, undefined, 0, false, '127.0.0.1', { startClaim: 'main-home-1' });

    const nonServe = fixture(['run', '--start-claim', 'main-home-1', 'do something']);
    await nonServe.run();
    expect(nonServe.processStub.exitCode).toBe(1);
    expect(nonServe.deps.runCommand).not.toHaveBeenCalled();

    const blank = fixture(['serve', '--start-claim', '   ']);
    await blank.run();
    expect(blank.processStub.exitCode).toBe(1);
    expect(blank.deps.serveCommand).not.toHaveBeenCalled();
  });

  it('joins and trims run positionals while forwarding workflow, model, and denied access', async () => {
    const f = fixture(['run', '  first', 'second  ', '--workflow', 'checks', '--model', 'chosen-model', '--no-workers', '--no-messaging']);
    await f.run();
    expect(f.deps.runCommand).toHaveBeenCalledExactlyOnceWith(f.home, '/work', 'first second', 'checks', 'chosen-model', { allowWorkers: false, allowMessaging: false });
    expect(f.deps.serveCommand).not.toHaveBeenCalled();
  });

  it('forwards an empty task and omitted access flags to runCommand so project defaults apply', async () => {
    const f = fixture(['run']);
    await f.run();
    expect(f.deps.runCommand).toHaveBeenCalledWith(f.home, '/work', '', undefined, undefined, {});
    // A usage error is not a writer entry: preparation must not create the home.
    expect(f.deps.prepareOperatorHome).toHaveBeenCalledExactlyOnceWith(f.home, 'run-usage');
  });

  it('forwards explicit --workers and --messaging overrides and rejects conflicting pairs', async () => {
    const explicit = fixture(['run', 'ship it', '--workers', '--messaging']);
    await explicit.run();
    expect(explicit.deps.runCommand).toHaveBeenCalledExactlyOnceWith(explicit.home, '/work', 'ship it', undefined, undefined, { allowWorkers: true, allowMessaging: true });

    const conflictWorkers = fixture(['run', 'ship it', '--workers', '--no-workers']);
    await conflictWorkers.run();
    expect(conflictWorkers.processStub.exitCode).toBe(1);
    expect(conflictWorkers.deps.runCommand).not.toHaveBeenCalled();

    const conflictMessaging = fixture(['run', 'ship it', '--messaging', '--no-messaging']);
    await conflictMessaging.run();
    expect(conflictMessaging.processStub.exitCode).toBe(1);
    expect(conflictMessaging.deps.runCommand).not.toHaveBeenCalled();
  });

  it('prepares Home before scaffolding init', async () => {
    const f = fixture(['init']);
    await f.run();
    expect(f.deps.prepareOperatorHome).toHaveBeenCalledWith(f.home, 'init');
    expect(f.deps.prepareOperatorHome).toHaveBeenCalledBefore(f.deps.initCommand);
    expect(f.deps.initCommand).toHaveBeenCalledExactlyOnceWith('/work');
  });

  it.each([{ args: [] }, { args: ['list'] }, { args: ['add', '/other'] }, { args: ['remove', 'project-id'] }])('forwards projects $args to the registry command', async ({ args: projectArgs }) => {
    const f = fixture(['projects', ...projectArgs]);
    f.deps.runProjectsCommand.mockResolvedValue(3);
    await f.run();
    expect(f.deps.runProjectsCommand).toHaveBeenCalledWith(projectArgs, { defaultRoot: '/work', home: f.home });
    expect(f.processStub.exitCode).toBe(3);
  });

  it('forwards all server-install flags and distinguishes an omitted port from its default', async () => {
    const f = fixture(['server-install', '--platform', 'ubuntu-vps', '--yes', '--domain', 'shop.example.com', '--reconfigure', 'tools,service', '--reinstall', '--external-proxy', '--bind-host', '172.17.0.1']);
    await f.run();
    expect(f.deps.serverCommand).toHaveBeenCalledWith('install', f.home, '/work', 'ubuntu-vps', {
      yes: true, domain: 'shop.example.com', reconfigure: 'tools,service', reinstall: true,
      port: undefined, externalProxy: true, bindHost: '172.17.0.1',
    });
  });

  it.each([
    { args: ['-p', '5678'], port: 5678 },
    { args: ['--port', '5678'], port: 5678 },
    { args: ['--port=5678'], port: 5678 },
    // node:util preserves the equals sign in a short option's value; keep the shipped Number conversion.
    { args: ['-p=5678'], port: NaN },
  ])('treats $args as an explicit server-install port', async ({ args, port }) => {
    const f = fixture(['server-install', ...args]);
    await f.run();
    expect(f.deps.serverCommand).toHaveBeenCalledWith('install', f.home, '/work', undefined, {
      yes: false, reconfigure: undefined, reinstall: false, domain: undefined,
      port, externalProxy: false, bindHost: undefined,
    });
  });

  it.each(['deploy', 'uninstall'])('forwards server-%s flags without install-only options', async (mode) => {
    const f = fixture([`server-${mode}`, '--platform', 'ubuntu-vps', '--domain', 'shop.example.com', '--yes', '--port', '5678', '--external-proxy']);
    await f.run();
    expect(f.deps.serverCommand).toHaveBeenCalledWith(mode, f.home, '/work', 'ubuntu-vps', { yes: true, domain: 'shop.example.com' });
  });

  it('prints the same help and exits 1 for an unknown command without preparing Home', async () => {
    const unknown = fixture(['nonsense']);
    const help = fixture(['--help']);
    await unknown.run();
    await help.run();
    expect(unknown.deps.console.error.mock.calls).toEqual([
      ['unknown command: nonsense\n'],
    ]);
    expect(unknown.deps.console.log.mock.calls).toEqual(help.deps.console.log.mock.calls);
    expect(unknown.processStub.exitCode).toBe(1);
    expect(unknown.deps.prepareOperatorHome).not.toHaveBeenCalled();
  });

  it('answers `hsq webhook` with the saved-webhooks notice before it parses a flag, and without saved webhooks as unknown', async () => {
    const fresh = fixture(['webhook', 'send', 'x']);
    await fresh.run();
    expect(fresh.deps.console.error.mock.calls).toEqual([['unknown command: webhook\n']]);
    expect(fresh.processStub.exitCode).toBe(1);

    const saved = fixture(['webhook', 'send', 'x', '--message', 'y']);
    const sandboxDir = mkdtempSync(join(tmpdir(), 'cli-saved-webhooks-'));
    try {
      const home = Home.sandbox(sandboxDir);
      saved.deps.resolveCliHome.mockReturnValue(home);
      await mergeWriteWorkspaceConfig(config => {
        config.projects.push({ id: 'shop', root: '/shop', webhook: { url: 'https://bot.example/hook', token: 'secret' } } as never);
      }, home);
      await saved.run();
    } finally {
      rmSync(sandboxDir, { recursive: true, force: true });
    }
    expect(saved.deps.console.error.mock.calls).toEqual([[savedWebhooksNotice(1)]]);
    expect(saved.deps.console.log).not.toHaveBeenCalled();
    expect(saved.deps.parseArgs).not.toHaveBeenCalled();
    expect(saved.processStub.exitCode).toBe(1);
  });

  it('keeps parse errors rejecting after the subcommand dispatcher declines them', async () => {
    const f = fixture(['--unknown-option']);
    await expect(f.run()).rejects.toThrow('Unknown option');
    expect(f.deps.runSubcommand).toHaveBeenCalledBefore(f.deps.parseArgs);
    expect(f.deps.resolveCliHome).not.toHaveBeenCalled();
  });
});

describe('startup environment', () => {
  it.each(['HOME', 'REMOTE'])('refuses old-only %s before accessing a home', async suffix => {
    const f = fixture();
    f.processStub.env = { [`CEZ_${suffix}`]: '1', [`HSQ_${suffix}`]: '' };
    await expect(f.run()).rejects.toThrow(`HSQ_${suffix}`);
    expect(f.deps.resolveCliHome).not.toHaveBeenCalled();
    expect(f.deps.serveCommand).not.toHaveBeenCalled();
  });

  it('names ignored settings on serve, not on task commands', async () => {
    const f = fixture();
    f.processStub.env = { CEZ_X: 'secret' };
    await f.run();
    expect(f.deps.console.error).toHaveBeenCalledExactlyOnceWith('[hsq] Ignored environment names: CEZ_X. Use the matching HSQ_* names.');
    const task = fixture(['task', 'list']);
    task.processStub.env = f.processStub.env;
    task.deps.runSubcommand.mockResolvedValue(0);
    await task.run();
    expect(task.deps.console.error).not.toHaveBeenCalled();
  });
});

describe('CLI metadata', () => {
  it.each(['cez', 'cezarion', 'hsq'])('prints only the package version on stdout for %s', async name => {
    for (const flag of ['--version', '-v']) {
      const f = fixture([flag]);
      f.processStub.argv[1] = `/bin/${name}`;
      await main(f.deps as unknown as CliDeps);
      expect(f.deps.console.log.mock.calls).toEqual([['1.2.3']]);
      expect(f.processStub.exitCode ?? 0).toBe(0);
      expect(f.deps.console.error).toHaveBeenCalledTimes(0);
      expect(f.deps.resolveCliHome).not.toHaveBeenCalled();
      expect(f.deps.getRepoInfo).not.toHaveBeenCalled();
    }
  });
});

describe('boot choice', () => {
  it.each([
    [['--help'], true], [['-h'], true], [['--version'], false], [['-v'], false], [['run', '--help'], true],
    [['artifact', 'publish', 'f'], false],
    [['backup', '--help'], false], [['remote-settings', '--help'], false],
    [['--no-such-flag'], false],
    [[], true], [['--port', '5000'], true], [['run', 'task'], true], [['init'], true], [['discover'], true], [['task'], true],
    [['plugins'], true], [['message', 'inbox'], true],
    [['worker', 'list'], true], [['worker', 'inspect', 'id'], true], [['worker', 'collect'], true], [['worker', 'wait'], true], [['worker', 'spawn'], true],
    [['backup', 'list'], true], [['automation', 'list'], true], [['job', 'start', 'x'], true],
    [['my-plugin-command'], true], [['nope', '--flag'], true], [['--repo', '/r', 'nope'], true],
  ] as const)('%j boots the runtime: %s', (argv, runtime) => {
    expect(cliNeedsRuntime(argv)).toBe(runtime);
  });

  it('points help to hsq plugins', async () => {
    const f = fixture(['--help']);
    f.processStub.argv[1] = '/bin/hsq';
    await f.run();
    expect(f.deps.console.log.mock.calls[0]![0]).toContain('Bundled features and plugins can add commands: run `hsq plugins` to list them.');
  });
});
