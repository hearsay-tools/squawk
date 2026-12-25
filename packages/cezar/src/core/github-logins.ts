import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';
import { parse as parseYaml } from 'yaml';
import { z } from 'zod';
import type { Home } from '../home/home.ts';
import { HomeStore, readHomeFile } from '../home/store.ts';
import { expandTilde } from '../paths.ts';

export const GITHUB_LOGIN_ID_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;

const githubLoginSchema = z.object({
  id: z.string().regex(GITHUB_LOGIN_ID_RE),
  kind: z.literal('folder'),
  configDir: z.string().min(1).max(4096),
  account: z.object({ login: z.string().min(1).max(200), id: z.number().int().positive() }),
}).passthrough();

const settingSchema = z.object({ login: z.string().regex(GITHUB_LOGIN_ID_RE).optional() }).passthrough();
const projectSchema = z.object({
  agents: settingSchema.default({}),
  cockpit: settingSchema.default({}),
}).passthrough();

export const githubLoginStoreSchema = z.object({
  version: z.literal(1).default(1),
  logins: z.array(githubLoginSchema).default([]),
  projects: z.record(z.string(), projectSchema).default({}),
}).passthrough();

export type GithubLogin = z.infer<typeof githubLoginSchema>;
export type GithubLoginStore = z.infer<typeof githubLoginStoreSchema>;

export class GithubLoginStoreError extends Error {
  constructor(message: string, options?: ErrorOptions) { super(message, options); this.name = 'GithubLoginStoreError'; }
}

export function defaultGithubLoginStore(): GithubLoginStore { return githubLoginStoreSchema.parse({}); }

/** Read the folder-login store. Unlike the older agent-account store, corruption is actionable. */
export function loadGithubLogins(home: Home): GithubLoginStore {
  if (!existsSync(home.githubLogins)) return defaultGithubLoginStore();
  let raw: string;
  try { raw = readHomeFile(home.githubLogins); }
  catch (error) {
    throw new GithubLoginStoreError(`GitHub login store is unreadable: ${home.githubLogins}`, { cause: error });
  }
  try {
    const parsed = githubLoginStoreSchema.safeParse(JSON.parse(raw));
    if (!parsed.success) throw new Error(parsed.error.issues.map(issue => issue.path.join('.') + ': ' + issue.message).join('; '));
    return parsed.data;
  } catch (error) {
    throw new GithubLoginStoreError(`GitHub login store is corrupt: ${home.githubLogins}`, { cause: error });
  }
}

export async function mergeWriteGithubLogins(
  home: Home,
  mutator: (store: GithubLoginStore) => GithubLoginStore | void,
): Promise<GithubLoginStore> {
  const store = new HomeStore(home);
  return store.transaction(() => {
    const current = loadGithubLogins(home);
    const next = githubLoginStoreSchema.parse(mutator(current) ?? current);
    store.writeJson(home.githubLogins, next);
    return next;
  }, [home.githubLogins]);
}

/** The login that a project's setting names; undefined for the host login. A missing login is an error. */
function selectedLogin(home: Home, projectRoot: string, setting: 'agents' | 'cockpit'): GithubLogin | undefined {
  const store = loadGithubLogins(home);
  const selected = store.projects[resolve(projectRoot)]?.[setting].login;
  if (selected === undefined) return undefined;
  const login = store.logins.find(entry => entry.id === selected);
  if (!login) throw new GithubLoginStoreError(`GitHub ${setting === 'agents' ? 'Agents' : 'Cockpit'} login '${selected}' is missing from ${home.githubLogins}`);
  return login;
}

export function githubAgentsLogin(home: Home, projectRoot: string): GithubLogin | undefined {
  return selectedLogin(home, projectRoot, 'agents');
}

export function githubCockpitLogin(home: Home, projectRoot: string): GithubLogin | undefined {
  return selectedLogin(home, projectRoot, 'cockpit');
}

export function githubLoginPath(login: GithubLogin): string {
  const path = expandTilde(login.configDir);
  if (!isAbsolute(path)) throw new GithubLoginStoreError(`GitHub login folder must be absolute after tilde expansion: ${login.id}`);
  return path;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Read the active GitHub token without ever returning it. */
export function githubLoginToken(configDir: string, host = 'github.com'): { user: string; id: number | undefined; fingerprint: string } {
  const hosts = resolve(expandTilde(configDir), 'hosts.yml');
  if (!existsSync(hosts)) throw new GithubLoginStoreError(`GitHub login folder has no hosts.yml: ${configDir}`);
  let parsed: unknown;
  try { parsed = parseYaml(readFileSync(hosts, 'utf8')); } catch (error) {
    throw new GithubLoginStoreError(`GitHub login hosts.yml is unreadable: ${configDir}`, { cause: error });
  }
  if (!isRecord(parsed)) throw new GithubLoginStoreError(`GitHub login hosts.yml is invalid: ${configDir}`);
  const entry = Object.entries(parsed).find(([key, value]) => key.toLowerCase() === host.toLowerCase() && isRecord(value))?.[1];
  if (!isRecord(entry)) throw new GithubLoginStoreError(`GitHub login has no credentials for ${host}: ${configDir}`);
  const user = typeof entry.user === 'string' ? entry.user.trim() : '';
  const users = isRecord(entry.users) ? entry.users : undefined;
  const activeUser = user && users && isRecord(users[user]) ? users[user] : undefined;
  const tokenValue = activeUser && typeof activeUser.oauth_token === 'string' ? activeUser.oauth_token : entry.oauth_token;
  const token = typeof tokenValue === 'string' ? tokenValue.trim() : '';
  if (!user || !token) throw new GithubLoginStoreError(`GitHub login has no token for ${host}: ${configDir}`);
  const id = typeof entry.user_id === 'number' && Number.isInteger(entry.user_id) ? entry.user_id : undefined;
  return { user, id, fingerprint: createHash('sha256').update(token).digest('hex').slice(0, 16) };
}
