import type { Home } from '../home/home.ts';
import { readdir, realpath } from 'node:fs/promises';
import { relative, isAbsolute, sep } from 'node:path';
import { lstatSync, realpathSync } from 'node:fs';
import { runnerDefinition } from '../core/runner-registry.ts';
import { profileEnv, looksLikeProfileDir } from '../core/agent-profiles.ts';
import type { ProviderId } from '../core/provider-auth.ts';
import { agentHomeDir, expandTilde } from '../paths.ts';
import {
  DEFAULT_AGENT_ACCOUNT_ID,
  loadAgentAccounts,
  readAgentAccountSource,
  selectionFor,
  type AgentAccount,
  type AgentAccountStore,
} from './agent-accounts.ts';

/**
 * Resolving an agent account against `~/.cezar/agent-accounts.json` — the I/O half of
 * `src/core/agent-profiles.ts` (which stays pure and owns the vendor knowledge).
 *
 * Nothing here is cached. `~/.cezar/` is shared by every Squawk process on the machine (a `serve`
 * per repo, headless `hsq run`s, a settings PUT), so a snapshot is a staleness bug waiting to
 * happen — and one small JSON read is free next to spawning an agent CLI.
 */

/** An account as the rest of the codebase consumes it: id, provider, and the dir to point at. */
export interface ResolvedAgentProfile {
  id: string;
  provider: ProviderId;
  label: string;
  /** As stored (`~` kept) — what the user typed, or the discovered default's path. */
  configDir: string;
  /** Expanded absolute path — what actually gets handed to the CLI. */
  path: string;
  /** True for the discovered account, which is never stored and cannot be edited or deleted. */
  isDefault: boolean;
}

/**
 * The implicit account for a provider: whatever `agentHomeDir()` discovers, which already
 * honours the vendors' own `CLAUDE_CONFIG_DIR` / `CODEX_HOME` / `XDG_CONFIG_HOME`. Setting one of
 * those on the Squawk process therefore moves the DEFAULT account rather than being ignored.
 */
export function defaultAgentProfile(
  provider: ProviderId,
  env: NodeJS.ProcessEnv = process.env,
): ResolvedAgentProfile {
  const path = agentHomeDir(provider, env);
  return {
    id: DEFAULT_AGENT_ACCOUNT_ID,
    provider,
    label: 'Default',
    configDir: path,
    path,
    isDefault: true,
  };
}

/** Expand a stored account into its resolved form. Pure; the caller supplies the row. */
export function resolveStoredProfile(account: AgentAccount): ResolvedAgentProfile {
  return {
    id: account.id,
    provider: account.provider,
    label: account.label || account.id,
    configDir: account.configDir,
    path: expandTilde(account.configDir),
    isDefault: false,
  };
}

/** Every account for `provider`, discovered default first, then the stored extras in file order. */
export function profilesForProvider(
  store: Pick<AgentAccountStore, 'accounts'>,
  provider: ProviderId,
  env: NodeJS.ProcessEnv = process.env,
): ResolvedAgentProfile[] {
  return [
    defaultAgentProfile(provider, env),
    ...store.accounts.filter((a) => a.provider === provider).map(resolveStoredProfile),
  ];
}

/** Every account across every provider — the listing route's source. */
export function listAgentProfiles(
  store: Pick<AgentAccountStore, 'accounts'>,
  providers: readonly ProviderId[],
  env: NodeJS.ProcessEnv = process.env,
): ResolvedAgentProfile[] {
  return providers.flatMap((provider) => profilesForProvider(store, provider, env));
}

/**
 * Resolve explicit choice, then project selection, then discovered default. Unknown selections
 * fall back here.
 */
export function selectProfile(
  store: AgentAccountStore,
  options: { provider: ProviderId; repoRoot?: string | undefined; profileId?: string | undefined; env?: NodeJS.ProcessEnv },
): ResolvedAgentProfile {
  const { provider, repoRoot, profileId } = options;
  const env = options.env ?? process.env;
  const chosen = profileId ?? selectionFor(store, repoRoot, provider);
  if (chosen === undefined || chosen === DEFAULT_AGENT_ACCOUNT_ID) return defaultAgentProfile(provider, env);
  const stored = store.accounts.find((a) => a.id === chosen && a.provider === provider);
  return stored ? resolveStoredProfile(stored) : defaultAgentProfile(provider, env);
}

/**
 * The env a spawned `provider` process needs for the account selected by `repoRoot`/`profileId`.
 *
 * `{}` for the default account, which is the whole point: the zero-config path adds nothing to the
 * child environment. Reads the store per call (see the module note). An unreadable home degrades to
 * the default account, which is the behaviour Squawk had before accounts existed.
 */
export async function resolveProfileEnvForRoot(
  repoRoot: string | undefined,
  provider: ProviderId,
  profileId: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
  home: Home,
): Promise<{ profile: ResolvedAgentProfile; env: Record<string, string>; accountHome?: string }> {
  let store: AgentAccountStore;
  try {
    store = await loadAgentAccounts(home);
  } catch {
    return { profile: defaultAgentProfile(provider, env), env: {} };
  }
  const chosen = profileId ?? selectionFor(store, repoRoot, provider);
  const profile = selectProfile(store, { provider, repoRoot, profileId, env });
  // An explicitly named account that is missing or ambiguous must not silently regain the default
  // account's trusted provider declarations. Keep the existing default env fallback, but withhold
  // the discovery identity so the launch remains least privilege.
  const trustedDefault = chosen === undefined || chosen === DEFAULT_AGENT_ACCOUNT_ID;
  const canDiscover = (!profile.isDefault || trustedDefault) && runnerDefinition(provider).env.providerKeyFiles?.length;
  return {
    profile,
    env: profile.isDefault ? {} : profileEnv(provider, profile.path),
    ...(canDiscover && isTrustedAccountHome(profile.path, repoRoot) && unambiguousAccount(home, profile) ? { accountHome: profile.path } : {}),
  };
}

// Account loading salvages damaged files for launch compatibility. That fallback must not
// authorize new environment grants, nor may the first of two duplicate rows decide them.
function unambiguousAccount(home: Home, profile: ResolvedAgentProfile): boolean {
  try {
    const stat = lstatSync(home.agentAccounts);
    if (!stat.isFile()) return false;
    const { rows, value } = readAgentAccountSource(home);
    if (!value) return false;
    if (profile.isDefault) return true;
    const matching = rows.filter(row => row && typeof row === 'object' && 'id' in row && row.id === profile.id);
    const row = matching[0];
    return matching.length === 1 && !!row && typeof row === 'object' && 'configDir' in row && row.configDir === profile.configDir;
  } catch (error) {
    return profile.isDefault && (error as NodeJS.ErrnoException).code === 'ENOENT';
  }
}

export function isTrustedAccountHome(accountHome: string, repoRoot: string | undefined): boolean {
  if (!isAbsolute(accountHome)) return false;
  try {
    if (!repoRoot || !isAbsolute(repoRoot)) return false;
    const linkStat = lstatSync(accountHome);
    if (!linkStat.isDirectory() || linkStat.isSymbolicLink()) return false;
    const realAccountHome = realpathSync(accountHome);
    const realRepoRoot = realpathSync(repoRoot);
    if (realAccountHome !== accountHome || !lstatSync(realRepoRoot).isDirectory()) return false;
    const rel = relative(realRepoRoot, realAccountHome);
    return rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel);
  } catch {
    return false;
  }
}

/** Whether an account's directory exists and looks like the agent wrote it. Never throws. */
export async function profileDirState(
  provider: ProviderId,
  path: string,
): Promise<{ exists: boolean; looksValid: boolean }> {
  let entries: string[];
  try {
    entries = await readdir(path);
  } catch {
    return { exists: false, looksValid: false };
  }
  return { exists: true, looksValid: looksLikeProfileDir(provider, entries) };
}

/**
 * Which login a runtime-auth self-check must interrogate for a recorded `profileId`.
 *
 * Three answers, deliberately distinct because they demand different behavior from the caller:
 *
 * - `{ kind: 'default' }` — the step ran on the discovered account (no id, or the reserved
 *   `default`), so probing bare is correct and is the whole zero-config path.
 * - `{ kind: 'profile', … }` — a stored account; verify THAT login, not whichever one happens to
 *   be default. A named account can be rejected while the default is fine, and clearing the
 *   incident on the default's answer would let every future run on the broken account fail again.
 * - `null` — the id names no account we can see (dangling reference, unreadable store). The caller
 *   must KEEP the incident latched: an unverifiable rejection is not a recovered one, and
 *   `selectProfile`'s silent degrade-to-default is exactly the wrong policy here.
 */
export type RuntimeAuthVerificationTarget =
  | { kind: 'default' }
  | { kind: 'profile'; id: string; configDir: string };

export async function resolveRuntimeAuthVerificationTarget(
  provider: ProviderId,
  profileId: string | undefined,
  home: Home,
): Promise<RuntimeAuthVerificationTarget | null> {
  if (profileId === undefined || profileId === DEFAULT_AGENT_ACCOUNT_ID) return { kind: 'default' };
  let store: AgentAccountStore;
  try {
    store = await loadAgentAccounts(home);
  } catch {
    return null;
  }
  const account = store.accounts.find((a) => a.id === profileId && a.provider === provider);
  return account
    ? { kind: 'profile', id: account.id, configDir: resolveStoredProfile(account).path }
    : null;
}

/**
 * Is `path` the same directory as an existing account's (or the default's)?
 *
 * Compared through `realpath` so two spellings of one dir — a symlink, a trailing slash — cannot
 * become two accounts that silently share a session store. A path that does not exist yet cannot
 * collide with anything, which is correct: the CLI has not created it, so it is nobody's home.
 */
export async function sameProfileDir(a: string, b: string): Promise<boolean> {
  if (a === b) return true;
  try {
    return (await realpath(a)) === (await realpath(b));
  } catch {
    return false;
  }
}
