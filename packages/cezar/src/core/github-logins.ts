import { createHash } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';
import { parse as parseYaml } from 'yaml';
import { z } from 'zod';
import { githubAppIdSchema, githubAppLevelSchema, githubAppPermissionsSchema, type GithubAppLevel, type GithubAppPermissions, type GithubLoginSetting } from '@open-mercato/cezar-contract/github-login-requests';
import type { Home } from '../home/home.ts';
import { HomeStore, readHomeFile } from '../home/store.ts';
import { expandTilde } from '../paths.ts';
import { githubAppLevelPermissions } from './github-app-levels.ts';

export const GITHUB_LOGIN_ID_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;

const accountSchema = z.object({ login: z.string().min(1).max(200), id: z.number().int().positive() });
const folderLoginSchema = z.object({
  id: z.string().regex(GITHUB_LOGIN_ID_RE),
  kind: z.literal('folder'),
  configDir: z.string().min(1).max(4096),
  account: accountSchema,
}).passthrough();
/** `account.id` is the id of the App's bot user, which the commit author needs. The key is in a file of its own. */
const appLoginSchema = z.object({
  id: z.string().regex(GITHUB_LOGIN_ID_RE),
  kind: z.literal('github-app'),
  appId: githubAppIdSchema,
  account: accountSchema,
}).passthrough();
const githubLoginSchema = z.discriminatedUnion('kind', [folderLoginSchema, appLoginSchema]);

const settingSchema = z.object({
  login: z.string().regex(GITHUB_LOGIN_ID_RE).optional(),
  /** Only for a GitHub App. */
  level: githubAppLevelSchema.optional(),
  /** Only for the level `custom`. */
  permissions: githubAppPermissionsSchema.optional(),
}).passthrough();
const projectSchema = z.object({
  agents: settingSchema.default({}),
  cockpit: settingSchema.default({}),
}).passthrough();

export const githubLoginStoreSchema = z.object({
  version: z.literal(1).default(1),
  logins: z.array(githubLoginSchema).refine(
    logins => logins.every(login => login.kind !== 'github-app' || login.id === githubAppLoginId(login.appId)),
    'the id of a GitHub App login must be app-<App ID>',
  ).default([]),
  projects: z.record(z.string(), projectSchema).default({}),
}).passthrough();

export type GithubFolderLogin = z.infer<typeof folderLoginSchema>;
export type GithubAppLogin = z.infer<typeof appLoginSchema>;
export type GithubLogin = z.infer<typeof githubLoginSchema>;
export type GithubLoginStore = z.infer<typeof githubLoginStoreSchema>;

/** The login of one setting. An App has the permissions that the project asks for. */
export type GithubLoginChoice =
  | { kind: 'folder'; login: GithubFolderLogin }
  | { kind: 'github-app'; login: GithubAppLogin; level: GithubAppLevel; permissions: GithubAppPermissions };

/** One App is one login, so its id is in its key file name too. */
export function githubAppLoginId(appId: number): string { return `app-${appId}`; }

export class GithubLoginStoreError extends Error {
  constructor(message: string, options?: ErrorOptions) { super(message, options); this.name = 'GithubLoginStoreError'; }
}

/** The store is good, but one setting names a login that Squawk cannot use. The message is the end of a sentence, without a path. */
export class GithubLoginSettingError extends GithubLoginStoreError {
  constructor(readonly loginId: string, reason: string) { super(`'${loginId}' ${reason}`); this.name = 'GithubLoginSettingError'; }
}

export function defaultGithubLoginStore(): GithubLoginStore { return githubLoginStoreSchema.parse({}); }

/** Read the login store. Unlike the older agent-account store, corruption is actionable. Only a file
 *  that does not exist is an empty store: a clean-up removes what the store does not name. */
export function loadGithubLogins(home: Home): GithubLoginStore {
  let raw: string;
  try {
    statSync(home.githubLogins);
    raw = readHomeFile(home.githubLogins);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return defaultGithubLoginStore();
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

/**
 * Read the store and change it under the lock of the home. The lock covers what else `operation`
 * writes, so a key file and its login change together. `operation` is synchronous.
 */
export function githubLoginTransaction<T>(home: Home, operation: (store: GithubLoginStore, save: (next: GithubLoginStore) => void) => T): T {
  const files = new HomeStore(home);
  return files.transaction(() => operation(loadGithubLogins(home), next => {
    files.writeJson(home.githubLogins, githubLoginStoreSchema.parse(next));
  }), [home.githubLogins]);
}

export async function mergeWriteGithubLogins(
  home: Home,
  mutator: (store: GithubLoginStore) => GithubLoginStore | void,
): Promise<GithubLoginStore> {
  return githubLoginTransaction(home, (current, save) => {
    const next = githubLoginStoreSchema.parse(mutator(current) ?? current);
    save(next);
    return next;
  });
}

/** A login with a level, as one setting uses it. An App without a level never means "all permissions". */
export function githubLoginChoice(login: GithubLogin, level: GithubAppLevel | undefined, permissions: GithubAppPermissions | undefined): GithubLoginChoice {
  if (login.kind === 'folder') {
    if (level !== undefined || permissions !== undefined) throw new GithubLoginSettingError(login.id, 'is a folder login, which cannot have a level');
    return { kind: 'folder', login };
  }
  if (level === undefined) throw new GithubLoginSettingError(login.id, 'is a GitHub App, which needs a level');
  if ((level === 'custom') !== (permissions !== undefined)) throw new GithubLoginSettingError(login.id, 'needs a permission list with the level custom, and only with it');
  return { kind: 'github-app', login, level, permissions: githubAppLevelPermissions(level, permissions) };
}

/** The login that a project's setting names; undefined for the host login. A missing login is an error. */
function selectedLogin(store: GithubLoginStore, projectRoot: string, setting: GithubLoginSetting): GithubLoginChoice | undefined {
  const { login: selected, level, permissions } = store.projects[resolve(projectRoot)]?.[setting] ?? {};
  if (selected === undefined) return undefined;
  const login = store.logins.find(entry => entry.id === selected);
  if (!login) throw new GithubLoginSettingError(selected, 'is missing from the saved logins');
  return githubLoginChoice(login, level, permissions);
}

export function githubAgentsLogin(home: Home, projectRoot: string, store = loadGithubLogins(home)): GithubLoginChoice | undefined {
  return selectedLogin(store, projectRoot, 'agents');
}

export function githubCockpitLogin(home: Home, projectRoot: string, store = loadGithubLogins(home)): GithubLoginChoice | undefined {
  return selectedLogin(store, projectRoot, 'cockpit');
}

export function githubLoginPath(login: GithubFolderLogin): string {
  const path = expandTilde(login.configDir);
  if (!isAbsolute(path)) throw new GithubLoginStoreError(`GitHub login folder must be absolute after tilde expansion: ${login.id}`);
  return path;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** The active GitHub token of a login folder as a hash. */
export function githubLoginToken(configDir: string, host = 'github.com'): { user: string; id: number | undefined; fingerprint: string } {
  const { value: _value, ...rest } = readGithubLoginToken(configDir, host);
  return rest;
}

/** `value` is the token itself. Only the environment of one check may hold it. */
export function readGithubLoginToken(configDir: string, host = 'github.com'): { user: string; id: number | undefined; fingerprint: string; value: string } {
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
  return { user, id, fingerprint: createHash('sha256').update(token).digest('hex').slice(0, 16), value: token };
}
