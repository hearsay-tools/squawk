import { productIdentity } from '../home/identity.ts';
import { productEnv } from '../core/product-env.ts';
import { realpath } from 'node:fs/promises';
import { basename, dirname, resolve } from 'node:path';
import { projectsResponseSchema } from '@open-mercato/cezar-contract/projects';
import { cockpitForProject, fetchJson, TaskCliError, type Cockpit, type FetchFn } from './http.ts';
import { runGit } from '../git-command.ts';

/**
 * Which cockpit serves this checkout (#504, spec 2026-09-24-cez-task-cli). Zero config: probe the
 * historical auto-port range (also covering deliberately selected ports) and match the
 * registry's project roots against this repo. Never starts a server and never writes anything
 * — a missing cockpit is an answer, not a fallback.
 */

/** Retain discovery of older auto-port cockpits and explicitly selected nearby ports. */
export const COCKPIT_PORTS: readonly number[] = Array.from({ length: 50 }, (_, index) => 4321 + index);
/** How long a silent port may hold back a match that another port gave. */
const SILENT_PORT_GRACE_MS = 1_500;
/** Hang guard: a port that accepts and never answers. A refused connection never waits for it. */
const ANSWER_LIMIT_MS = 5_000;

function git(cwd: string, args: string[], signal?: AbortSignal): Promise<string | undefined> {
  return runGit(['-C', cwd, ...args], { timeout: 5_000, ...(signal ? { signal } : {}) }).then(({ stdout }) => stdout.trim(), () => undefined);
}

async function realpathOr(path: string): Promise<string> {
  try { return await realpath(path); } catch { return resolve(path); }
}

/**
 * The main checkout that owns `dir`. A task worktree's common git dir is the parent repo's
 * `.git`, so this is what maps `.ai/cezar/worktrees/<id>` back to the project that ran it.
 * Submodules instead keep their git dir under `.git/modules/` and record `core.worktree`.
 */
export async function checkoutRoot(dir: string, signal?: AbortSignal): Promise<string> {
  const common = await git(dir, ['rev-parse', '--path-format=absolute', '--git-common-dir'], signal);
  if (common && basename(common) === '.git') return realpathOr(dirname(common));
  if (common) {
    // Read the main worktree's config, not a linked worktree override. Git resolves a relative
    // core.worktree against this shared git dir, even when the caller is in a task worktree.
    const main = await git(dir, ['--git-dir', common, 'config', '--path', '--get', 'core.worktree'], signal);
    if (main) return realpathOr(resolve(common, main));
  }
  const top = await git(dir, ['rev-parse', '--show-toplevel'], signal);
  return realpathOr(top ?? dir);
}

interface Candidate { origin: string; projects: Array<{ id: string; root: string }>; bootProject: string | null }

/** The registry with its roots, which only a cockpit answers. `/health` can wait for Git and names no root. */
async function readCockpit(origin: string, signal: AbortSignal, fetchImpl?: FetchFn): Promise<Candidate | undefined> {
  const registry = await fetchJson(`${origin}/api/v1/projects`, { signal, ...(fetchImpl ? { fetch: fetchImpl } : {}) });
  const parsed = projectsResponseSchema.safeParse(registry.data);
  if (registry.status !== 200 || !parsed.success) return undefined;
  const projects = await Promise.all(parsed.data.projects.map(async (entry) => ({ id: entry.id, root: await realpathOr(entry.root) })));
  return { origin, projects, bootProject: parsed.data.bootProject };
}

export interface OriginScan<T> {
  /** The match on the first origin that has one. */
  match: T | undefined;
  /** Every cockpit that answered, in origin order. */
  live: T[];
  /** Origins that had not answered when the scan ended: neither a cockpit nor absent. */
  silent: string[];
}

/**
 * Ask every origin at once. The scan ends when all have answered or refused, when a match is known
 * and no earlier origin can still take precedence, or at the limit. `read` gives undefined, or
 * rejects, for an origin that is not a cockpit.
 */
export async function scanOrigins<T extends object>(
  origins: readonly string[],
  read: (origin: string, signal: AbortSignal) => Promise<T | undefined>,
  options: { isMatch?: (found: T) => boolean; limitMs?: number | undefined; signal?: AbortSignal | undefined } = {},
): Promise<OriginScan<T>> {
  // undefined: no answer yet. null: not a cockpit.
  const answers = origins.map((): T | null | undefined => undefined);
  let graceOver = false;
  const findMatch = (): T | undefined => {
    for (const answer of answers) {
      if (answer === undefined && !graceOver) return undefined;
      if (answer && options.isMatch?.(answer)) return answer;
    }
    return undefined;
  };
  let end = () => {};
  const ended = new Promise<void>((resolve) => { end = resolve; });
  const endIfKnown = () => { if (!answers.includes(undefined) || findMatch()) end(); };
  const endGrace = () => { graceOver = true; endIfKnown(); };
  const abandon = new AbortController();
  const signal = options.signal ? AbortSignal.any([abandon.signal, options.signal]) : abandon.signal;
  const grace = setTimeout(endGrace, SILENT_PORT_GRACE_MS);
  const limit = setTimeout(() => { endGrace(); end(); }, options.limitMs ?? ANSWER_LIMIT_MS);
  try {
    origins.forEach((origin, index) => {
      void read(origin, signal).catch(() => undefined).then((found) => { answers[index] = found ?? null; endIfKnown(); });
    });
    endIfKnown();
    await ended;
    return {
      match: findMatch(),
      live: answers.filter((answer): answer is T => !!answer),
      silent: origins.filter((_, index) => answers[index] === undefined),
    };
  } finally {
    clearTimeout(grace);
    clearTimeout(limit);
    abandon.abort();
  }
}

/** The loopback origins of `ports`, lowest port first. */
export function loopbackOrigins(ports: readonly number[] = COCKPIT_PORTS): string[] {
  return ports.map((port) => `http://127.0.0.1:${port}`);
}

function scanCockpits(
  origins: readonly string[],
  options: Pick<DiscoverOriginOptions, 'timeoutMs' | 'signal' | 'fetch'>,
  root?: string,
): Promise<OriginScan<Candidate>> {
  return scanOrigins(origins, (origin, signal) => readCockpit(origin, signal, options.fetch), {
    isMatch: (candidate) => candidate.projects.some((entry) => entry.root === root),
    limitMs: options.timeoutMs,
    signal: options.signal,
  });
}

/** The loopback ports a cockpit answers on, lowest first. */
export async function runningCockpitPorts(ports?: readonly number[]): Promise<number[]> {
  const { live } = await scanCockpits(loopbackOrigins(ports), {});
  return live.map(({ origin }) => Number(new URL(origin).port));
}

/** A silent server may be the cockpit, so this never says that none runs or to start one. */
function silentError(unknown: string, silent: readonly string[], timeoutMs = ANSWER_LIMIT_MS): TaskCliError {
  return new TaskCliError(2, { code: 'unavailable', error: `${unknown}: ${silent.join(', ')} did not answer within ${timeoutMs / 1000} s` });
}

/** The cockpit at an explicit URL. `hint` helps when nothing answers there. */
async function explicitCockpit(
  origin: string,
  options: Pick<DiscoverOriginOptions, 'urlSource' | 'timeoutMs' | 'signal' | 'fetch'>,
  hint: string,
): Promise<Candidate> {
  const { live: [found], silent } = await scanCockpits([origin], options);
  if (found) return found;
  if (silent.length > 0) throw silentError(`cannot reach the cockpit${sourceSuffix(options.urlSource)}`, silent, options.timeoutMs);
  throw new TaskCliError(2, {
    code: 'no-cockpit',
    error: `no Squawk cockpit answered at ${origin}${sourceSuffix(options.urlSource)}`,
    hint,
  });
}

export type UrlOverrideSource = '--url' | 'HSQ_URL';

/** Resolve an explicit cockpit URL override from CLI `--url` or `HSQ_URL`, naming its source. */
export function resolveUrlOverride(
  cliUrl: string | undefined,
  env: NodeJS.ProcessEnv,
): { url?: string; urlSource?: UrlOverrideSource } {
  if (cliUrl !== undefined) {
    if (cliUrl === '') return {};
    return { url: cliUrl.trim() || cliUrl, urlSource: '--url' };
  }
  const fromEnv = productEnv('URL', env)?.trim() || undefined;
  if (fromEnv) return { url: fromEnv, urlSource: 'HSQ_URL' };
  return {};
}

export interface DiscoverOptions {
  /** `--url` / `HSQ_URL`: skip the probe. */
  url?: string | undefined;
  /** Where `url` came from, for failure diagnostics and recovery hints. */
  urlSource?: UrlOverrideSource | undefined;
  /** True when the caller requires `--repo` to run local discovery (e.g. `resolveCockpit`). */
  requireRepoForLocalDiscovery?: boolean | undefined;
  repoDir: string;
  ports?: readonly number[];
  /** How long to wait for a server that accepts the connection and does not answer. */
  timeoutMs?: number;
  /** Abandons discovery: in-flight probes and git children end, and the call rejects. */
  signal?: AbortSignal;
  fetch?: FetchFn | undefined;
}

function sourceSuffix(urlSource?: UrlOverrideSource): string {
  return urlSource ? ` (from ${urlSource})` : '';
}

function explicitUrlHint(
  urlSource: UrlOverrideSource | undefined,
  origin: string,
  fallbackHint: string,
  root?: string,
  requireRepoForLocalDiscovery = false,
): string {
  const target = root ? `the local cockpit for ${root}` : 'a local cockpit';
  if (urlSource === 'HSQ_URL') {
    const action = requireRepoForLocalDiscovery ? 'unset HSQ_URL and pass --repo .' : 'unset HSQ_URL';
    return `${action} to discover ${target}, or start the cockpit at ${origin}`;
  }
  if (urlSource === '--url') {
    const action = requireRepoForLocalDiscovery ? 'replace it with --repo .' : 'omit it';
    return `check --url or ${action} to discover ${target}, or ${fallbackHint}`;
  }
  return fallbackHint;
}

function parseCockpitOrigin(url: string, urlSource?: UrlOverrideSource): string {
  try {
    return new URL(url).origin;
  } catch {
    throw new TaskCliError(64, { code: 'invalid_input', error: `invalid cockpit url${sourceSuffix(urlSource)}: ${url}` });
  }
}

export async function discoverCockpit(options: DiscoverOptions): Promise<Cockpit> {
  const root = await checkoutRoot(options.repoDir, options.signal);
  const hint = `start the cockpit in ${root} with: ${productIdentity().command}`;
  if (options.url) {
    const origin = parseCockpitOrigin(options.url, options.urlSource);
    const urlHint = explicitUrlHint(options.urlSource, origin, hint, root, options.requireRepoForLocalDiscovery);
    const found = await explicitCockpit(origin, options, urlHint);
    // A remote cockpit's roots are its own paths, so no match is the ordinary case there.
    const match = found.projects.find((entry) => entry.root === root);
    const id = match?.id ?? found.bootProject;
    if (id === null) {
      throw new TaskCliError(2, {
        code: 'no-cockpit',
        error: `cockpit at ${origin}${sourceSuffix(options.urlSource)} has no boot project and does not serve ${root}`,
        hint: urlHint,
      });
    }
    return cockpitForProject(origin, id, options.fetch);
  }
  const { match, silent } = await scanCockpits(loopbackOrigins(options.ports), options, root);
  const project = match?.projects.find((entry) => entry.root === root);
  if (match && project) return cockpitForProject(match.origin, project.id, options.fetch);
  if (silent.length > 0) throw silentError(`cannot tell whether a cockpit serves ${root}`, silent, options.timeoutMs);
  throw new TaskCliError(2, { code: 'no-cockpit', error: `no running cockpit serves ${root}`, hint });
}

export interface DiscoverOriginOptions {
  /** Explicit `--url` or `HSQ_URL`. */
  url?: string | undefined;
  /** Where `url` came from, for failure diagnostics and recovery hints. */
  urlSource?: UrlOverrideSource | undefined;
  /** Checkout directory to match first (defaults to cwd when omitted). */
  repoDir?: string | undefined;
  /** True when the caller explicitly passed `--repo`: do not fall back to another cockpit. */
  explicitRepo?: boolean | undefined;
  ports?: readonly number[] | undefined;
  timeoutMs?: number | undefined;
  signal?: AbortSignal | undefined;
  fetch?: FetchFn | undefined;
}

/**
 * Discover a running cockpit's origin without selecting a boot project (spec 2026-11-27-orchestrator-mcp-server).
 * Matches `url` directly when provided; otherwise probes local ports, preferring a cockpit serving
 * `repoDir`, and falling back to the single running local cockpit when `--repo` was not explicitly set.
 */
export async function discoverCockpitOrigin(options: DiscoverOriginOptions): Promise<{ origin: string }> {
  const cmd = productIdentity().command;
  if (options.url) {
    const origin = parseCockpitOrigin(options.url, options.urlSource);
    await explicitCockpit(origin, options, explicitUrlHint(options.urlSource, origin, `start the cockpit with: ${cmd}`));
    return { origin };
  }
  const root = options.repoDir ? await checkoutRoot(options.repoDir, options.signal) : undefined;
  const { match, live, silent } = await scanCockpits(loopbackOrigins(options.ports), options, root);
  if (match) return { origin: match.origin };
  const unknown = root ? `cannot tell whether a cockpit serves ${root}` : 'cannot tell whether a cockpit is running';
  if (silent.length > 0 && (live.length === 0 || (root && options.explicitRepo))) throw silentError(unknown, silent, options.timeoutMs);
  if (root && options.explicitRepo) {
    throw new TaskCliError(2, {
      code: 'no-cockpit',
      error: `no running cockpit serves ${root}`,
      hint: `start the cockpit in ${root} with: ${cmd}`,
    });
  }
  if (live.length === 1) return { origin: live[0]!.origin };
  if (live.length > 1) {
    const origins = live.map((candidate) => candidate.origin);
    throw new TaskCliError(2, {
      code: 'ambiguous-cockpit',
      error: `multiple running Squawk cockpits found (${origins.join(', ')}); pass --url <origin> or --repo <dir> to select one`,
      origins,
      hint: `re-run with --url ${origins[0]} or --repo <dir>`,
    });
  }
  throw new TaskCliError(2, {
    code: 'no-cockpit',
    error: root ? `no running cockpit serves ${root}` : 'no running Squawk cockpit found',
    hint: root ? `start the cockpit in ${root} with: ${cmd}` : `start the cockpit with: ${cmd}`,
  });
}

/** The env address first; discovery only when the caller named a cockpit or a checkout. */
export async function resolveCockpit(
  env: NodeJS.ProcessEnv,
  values: { url?: string; repo?: string },
  discover: ((options: DiscoverOptions) => Promise<Cockpit>) | undefined,
  noCockpit: string,
  options: { removeDiscoveryHint?: boolean } = {},
): Promise<Cockpit> {
  const address = productEnv('COCKPIT_URL', env)?.trim();
  const projectId = productEnv('PROJECT_ID', env)?.trim();
  if (address && projectId) {
    let origin: string;
    try { origin = new URL(address).origin; } catch {
      throw new TaskCliError(2, { code: 'no-cockpit', error: `HSQ_COCKPIT_URL is not a URL: ${address}` });
    }
    return { origin, projectId, api: `${origin}/api/v1/p/${encodeURIComponent(projectId)}` };
  }
  const override = resolveUrlOverride(values.url, env);
  if (override.url === undefined && values.url === undefined && values.repo === undefined) {
    throw new TaskCliError(2, { code: 'no-cockpit', error: noCockpit });
  }
  try {
    return await (discover ?? discoverCockpit)({
      url: override.url,
      ...(override.urlSource ? { urlSource: override.urlSource } : {}),
      ...(values.repo === undefined && override.url !== undefined ? { requireRepoForLocalDiscovery: true } : {}),
      repoDir: resolve(values.repo ?? process.cwd()),
    });
  } catch (error) {
    // Discovery's hint says to start a cockpit; this command never suggests that.
    if (options.removeDiscoveryHint && error instanceof TaskCliError) {
      const { hint: _hint, ...body } = error.body;
      throw new TaskCliError(error.exitCode, body);
    }
    throw error;
  }
}
