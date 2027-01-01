import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  assertInstallableId,
  assertSamePackage,
  assertSplitHome,
  buildCandidate,
  compareRelease,
  checkedEntry,
  withPluginsLock,
  parseInstallRequest,
  pluginIdFor,
  readManifestForMutation,
  reviewedPackage,
  reviewLines,
  squawkVersion,
  type Candidate,
  type PluginCommandContext,
  type ReviewedPackage,
} from './installer.ts';
import { requestForSource, runCommand, type CommandRunner, type PluginSourceRequest } from './sources.ts';

/**
 * `hsq plugins inspect` (spec 2026-12-25-plugin-marketplace § CLI, ADR 0092 § 3): fetch a package
 * and run the checks of `install` or `update` on it, with no change to the Squawk home and no
 * plugin code run. It stages outside the home. Only an entry-bound update inspection takes the
 * plugin lock, so another command cannot replace the admitted source during the review fetch.
 */
export interface PluginInspection extends ReviewedPackage {
  /** The installed version, only for an update. `digest` is absent when it has no trust record. */
  readonly previous?: { readonly version: string; readonly digest?: string };
  /** Only for an update: whether `hsq plugins update` would change nothing. */
  readonly unchanged?: boolean;
}

const STOP_SIGNALS = ['SIGINT', 'SIGTERM', 'SIGHUP'] as const;

/**
 * Fetch and check `request` in a private temporary folder. A stop signal ends the fetch first, then
 * the folder goes away, and then the signal ends the process.
 */
async function withCandidate<T>(context: PluginCommandContext, request: PluginSourceRequest, use: (candidate: Candidate) => T): Promise<T> {
  // A folder source is compared with this path by its real one.
  const stage = realpathSync(mkdtempSync(join(tmpdir(), 'hsq-plugin-inspect-')));
  const stopping = new AbortController();
  let stoppedBy: NodeJS.Signals | undefined;
  const stop = (signal: NodeJS.Signals) => {
    stoppedBy ??= signal;
    stopping.abort();
  };
  for (const signal of STOP_SIGNALS) process.on(signal, stop);
  const run: CommandRunner = (command, args, options) => (context.run ?? runCommand)(command, args, { ...options, signal: stopping.signal });
  try {
    const candidate = await buildCandidate({ ...context, run }, request, stage);
    await context.onStep?.('staged');
    return use(candidate);
  } finally {
    for (const signal of STOP_SIGNALS) process.removeListener(signal, stop);
    try {
      rmSync(stage, { recursive: true, force: true });
    } finally {
      if (stoppedBy) process.kill(process.pid, stoppedBy);
    }
  }
}

/** `hsq plugins inspect <source>`: what `install` would review. */
export async function inspectSource(sourceText: string, options: { readonly name?: string }, context: PluginCommandContext): Promise<PluginInspection> {
  assertSplitHome(context.home);
  const request = parseInstallRequest(sourceText, options.name, context.cwd);
  readManifestForMutation(context.home);
  return withCandidate(context, request, candidate => {
    const id = pluginIdFor(candidate, options.name);
    assertInstallableId(context, readManifestForMutation(context.home), id);
    return reviewedPackage(id, candidate);
  });
}

/** `hsq plugins inspect --update <id>`: what `update <id>` would review. */
export async function inspectUpdate(id: string, context: PluginCommandContext, expectEntry?: string): Promise<PluginInspection> {
  assertSplitHome(context.home);
  const inspect = () => inspectInstalled(id, context, expectEntry);
  return expectEntry === undefined ? inspect() : withPluginsLock(context, inspect);
}

function inspectInstalled(id: string, context: PluginCommandContext, expectEntry?: string): Promise<PluginInspection> {
  const installed = () => checkedEntry(context, readManifestForMutation(context.home), id, 'update', expectEntry);
  return withCandidate(context, requestForSource(installed().source), candidate => {
    // Another command can change the plugin during the fetch: compare with what is installed now.
    const previous = installed();
    assertSamePackage(previous, candidate);
    return {
      ...reviewedPackage(id, candidate),
      previous: { version: previous.version, ...(previous.digest === undefined ? {} : { digest: previous.digest }) },
      unchanged: compareRelease(context.home, previous, candidate.digest).unchanged,
    };
  });
}

/** The inspection as text for a terminal. `name` is the id that `--name` chose. */
export function inspectionLines(inspection: PluginInspection, context: PluginCommandContext, name?: string): string[] {
  const { previous, unchanged, digest, id } = inspection;
  const next = previous === undefined ? `hsq plugins install <source>${name === undefined ? '' : ` --name ${name}`}` : `hsq plugins update ${id}`;
  return [
    ...reviewLines(inspection, squawkVersion(context)),
    ...(previous ? [`  installed:      ${previous.version} ${previous.digest ?? '(no trust record)'}`] : []),
    '',
    unchanged ? `Plugin "${id}" is up to date.` : `Nothing changed. To accept only these files, run \`${next} --expect-digest ${digest}\`.`,
  ];
}
