#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveHome } from './home/resolve.ts';
import type { Home } from './home/home.ts';
import { main, defaultCliDeps } from './cli-dispatch.ts';
import type { TaskAccess } from './headless-run.ts';
import { prepareCommandRuntime } from './subcommands.ts';
import { onTerminal } from './serve-listener.ts';
import { installWindowsIdentityStore } from './workspaces/windows-identity-store.ts';

import { consumeDevChannel } from './core/product-env.ts';
import { captureUpdateLaunch } from './update-check/launch.ts';

// Snapshot once, before command preparation can start plugins or children.
const dev = consumeDevChannel(process.env);
function launchDirectory() {
  try { return process.cwd(); } catch { return ''; }
}
const launch = captureUpdateLaunch({ argv: process.argv, env: process.env, entry: fileURLToPath(import.meta.url),
  cwd: launchDirectory(), terminal: Boolean(process.stdin.isTTY && process.stdout.isTTY) });

// Workspace receipts and markers use the host's identity store (ADR 0032).
installWindowsIdentityStore();

// ---- workspace boot ----------------------------------------------------------

/**
 * Boot-time workspace bookkeeping (spec 2026-07-20-multi-project-workspace,
 * "Boot flow"): run pending `~/.cezar` migrations first, then register the
 * boot repo in the per-user project registry. Registration is suppressed for
 * task worktrees and `$HOME` itself (`shouldRegisterProject`) — the process
 * still serves those folders normally. Strictly non-fatal: the zero-config
 * law says a broken or read-only home degrades to a smaller cockpit, never a
 * failed boot, so any workspace error logs one warning and boot continues.
 *
 * Returns the boot project's registry id when registration happened —
 * `serveCommand` plumbs it into the server (`ServerDeps.bootProjectId`) so
 * `/api/projects` and `/api/v1/health` can name the boot project without a
 * lookup. Undefined when registration was suppressed or the workspace is
 * unavailable; the server then derives a fallback on its own.
 */
async function initWorkspace(repoRoot: string | undefined, home: Home): Promise<string | undefined> {
  try {
    const { runMigrations } = await import('./workspace/migrations.ts');
    const { registerProject, removedFromWorkspace, shouldRegisterProject } = await import('./workspace/projects.ts');
    await runMigrations({ bootRepoRoot: repoRoot ?? null, home });
    // A headless run also enters here; running a task is not a request to add the project back.
    if (repoRoot !== undefined && await shouldRegisterProject(repoRoot) && !await removedFromWorkspace(repoRoot, home)) {
      return (await registerProject(repoRoot, 'local', home)).id;
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.warn(`[hsq] workspace registry unavailable (${message}) — continuing without it`);
  }
  return undefined;
}

// ---- run (headless) ----------------------------------------------------------

/**
 * The "a cockpit is running" hint for headless `run` (task-cli/hint.ts). Loaded lazily, never
 * awaited: discovery overlaps the run (hearsay-tools/cezarion#1039), and the returned stop
 * abandons it when the run ends, so it can neither delay the run nor keep the process alive.
 */
function hintRunningCockpit(repoRoot: string): () => void {
  let stopped = false;
  let stop: (() => void) | undefined;
  void import('./task-cli/hint.ts').then(({ startCockpitHint }) => {
    if (!stopped) stop = startCockpitHint(repoRoot);
  }, () => { /* best effort */ });
  return () => { stopped = true; stop?.(); };
}

async function runCommand(
  home: Home,
  repoRoot: string,
  task: string,
  workflowName: string | undefined,
  model: string | undefined,
  access: TaskAccess,
): Promise<void> {
  if (!task) {
    console.error('usage: hsq run "<task>" [--workflow name] [--model model] [--no-workers] [--no-messaging]');
    process.exitCode = 1;
    return;
  }
  await prepareCommandRuntime('run');
  const { runHeadless, defaultHeadlessDeps } = await import('./headless-run.ts');
  const { openStore } = await import('./project-commands.ts');
  const { taskCleanups } = await import('./workspaces/task-cleanup.ts');
  const stopHint = hintRunningCockpit(repoRoot);
  try {
    await runHeadless(home, repoRoot, task, workflowName, model, access, { ...defaultHeadlessDeps, initWorkspace, openStore, onTerminal, workerCleanup: taskCleanups() });
  } finally {
    stopHint();
  }
}

// ---- helpers -----------------------------------------------------------------

function readOwnVersion(): string {
  try {
    const here = dirname(fileURLToPath(import.meta.url));
    const pkg = JSON.parse(readFileSync(join(here, '..', 'package.json'), 'utf8')) as { version?: string };
    return pkg.version ?? '0.0.0';
  } catch {
    return '0.0.0';
  }
}

// Dispatch seals the command table: cold for version and cold commands, a full boot otherwise.
main({
  ...defaultCliDeps, resolveCliHome: () => resolveHome({ purpose: 'cli' }), readOwnVersion, runCommand,
  initCommand: async (...args) => {
    await prepareCommandRuntime('init');
    return (await import('./project-commands.ts')).initCommand(...args);
  },
  serverCommand: async (...args) => {
    await prepareCommandRuntime(`server-${args[0]}`);
    return (await import('./server-command.ts')).serverCommand(...args);
  },
  serveCommand: async (home, root, port, open, bindHost, options) => {
    await prepareCommandRuntime('serve');
    const { serveCommand, defaultServeDeps } = await import('./serve-command.ts');
    const { openStore } = await import('./project-commands.ts');
    const { RunStore } = await import('./runs/store.ts');
    const { RunStoreOpenError } = await import('./runs/store-open-error.ts');
    const { projectPaths } = await import('./project-paths.ts');
    const { taskCleanups } = await import('./workspaces/task-cleanup.ts');
    /**
     * The boot project's store for `serve`. One that cannot open does not stop the
     * cockpit: the boot project answers every route with the reason (`RunStore.unavailable`), the
     * other projects work, and a restart once the cause is gone opens it.
     */
    const openBootStore = (repoRoot: string) => {
      try {
        return openStore(home, repoRoot, { keepLive: true });
      } catch (error) {
        if (!(error instanceof RunStoreOpenError)) throw error;
        console.error(`\n  ✗ ${error.message}\n`);
        return RunStore.unavailable(projectPaths(repoRoot).write, error);
      }
    };
    return serveCommand(home, root, port, open, bindHost, { ...defaultServeDeps, launch, dev, initWorkspace, openBootStore, readOwnVersion, workerCleanup: taskCleanups() }, options);
  },
}).catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
