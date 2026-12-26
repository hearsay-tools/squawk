import { isAbsolute } from 'node:path';
import { Hono } from 'hono';
import { finishGithubAppRegistrationSchema, githubAppParamSchema, setGithubLoginSchema, startGithubAppSchema, type GithubAppPermissionsResponse, type GithubLoginChoiceEntry, type GithubLoginEntry, type GithubLoginResponse, type GithubLoginSetting, type SetGithubLoginInput } from '@open-mercato/cezar-contract/github-login-requests';
import { deleteGithubApp, githubAppKeyMissing, githubAppState, parseGithubAppKey, readGithubAppKey, saveGithubApp, unfinishedGithubApps } from '../core/github-app-store.ts';
import { githubAppInstallationPermissions, githubAppMissingPermissions, identifyGithubApp } from '../core/github-login-folder.ts';
import { checkGithubAppChoice, identifyGithubLoginFolder, projectForgeLogin } from '../core/github-login-runtime.ts';
import { githubAgentsLogin, githubCockpitLogin, githubLoginChoice, githubLoginPath, GithubLoginSettingError, loadGithubLogins, mergeWriteGithubLogins, type GithubLogin, type GithubLoginChoice, type GithubLoginStore } from '../core/github-logins.ts';
import { productEnv } from '../core/product-env.ts';
import type { Home } from '../home/home.ts';
import { expandTilde } from '../paths.ts';
import { createGithubAppRegistrations, GithubAppRetryError } from './github-app-registrations.ts';
import { jsonZodValidator, paramZodValidator } from './validators.ts';
import type { ProjectApiEnv, ServerCapabilitiesFn } from './server-types.ts';

const messageOf = (error: unknown): string => error instanceof Error ? error.message : String(error);

/** An id for a new login: its GitHub name, with a number when that id is taken. An id that a setting still names after
 *  its login is gone is taken too, so a project never uses a new folder that nobody chose. */
function newLoginId(store: GithubLoginStore, account: string): string {
  const base = account.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 58) || 'login';
  const named = Object.values(store.projects).flatMap(({ cockpit, agents }) => [cockpit.login, agents.login]);
  const taken = new Set([...store.logins.map(login => login.id), ...named]);
  for (let n = 1; ; n += 1) {
    const id = n === 1 ? base : `${base}-${n}`;
    // `app-<number>` is the id of a GitHub App.
    if (!taken.has(id) && !/^app-\d+$/.test(id)) return id;
  }
}

type SettingInput = Extract<SetGithubLoginInput, { setting: unknown }>;

/** GitHub's account of a login folder, with the checks of the project's remote. */
async function folderAccount(root: string, folder: string): Promise<GithubLogin['account']> {
  if (!isAbsolute(folder)) throw new Error('The folder of a GitHub login must be an absolute path or start with ~/');
  return identifyGithubLoginFolder(projectForgeLogin(root, folder), folder);
}

async function addFolder(home: Home, root: string, configDir: string): Promise<void> {
  const account = await folderAccount(root, expandTilde(configDir));
  await mergeWriteGithubLogins(home, store => {
    // A folder that now holds another account is a new login. A project keeps the one it chose, which Squawk then refuses to use.
    const known = store.logins.find(login => login.kind === 'folder' && login.account.id === account.id && expandTilde(login.configDir) === expandTilde(configDir));
    const login: GithubLogin = { ...known, id: known?.id ?? newLoginId(store, account.login), kind: 'folder', configDir, account };
    return { ...store, logins: known ? store.logins.map(entry => entry.id === login.id ? login : entry) : [...store.logins, login] };
  });
}

/** Save an App after GitHub confirmed that the key is the key of this App ID. A wrong key replaces nothing. */
async function saveCheckedApp(home: Home, root: string, appId: number, privateKey: string): Promise<string> {
  const before = githubAppState(home, appId);
  const account = await identifyGithubApp(root, { appId, privateKey });
  saveGithubApp(home, { appId, privateKey, account }, before);
  return account.login;
}

/** Check the login for the project, and answer it as it is to be saved. */
async function checkedChoice(home: Home, root: string, choice: GithubLoginChoice): Promise<GithubLogin> {
  if (choice.kind === 'github-app') {
    await checkGithubAppChoice(home, choice, root);
    return choice.login;
  }
  const { login } = choice;
  const account = await folderAccount(root, githubLoginPath(login));
  if (account.id !== login.account.id) throw new Error(`The login '${login.id}' is saved for ${login.account.login}, but GitHub answered as ${account.login}`);
  return { ...login, account };
}

async function chooseLogin(home: Home, root: string, { setting, loginId, level, permissions }: SettingInput): Promise<void> {
  let checked: GithubLogin | undefined;
  if (loginId === null) {
    if (level !== undefined || permissions !== undefined) throw new Error('The host login has no level');
  } else {
    const saved = loadGithubLogins(home).logins.find(login => login.id === loginId);
    if (!saved) throw new Error(`There is no saved GitHub login '${loginId}'`);
    checked = await checkedChoice(home, root, githubLoginChoice(saved, level, permissions));
  }
  await mergeWriteGithubLogins(home, store => {
    const { login: _login, level: _level, permissions: _permissions, ...other } = store.projects[root]?.[setting] ?? {};
    const chosen = checked && { ...other, login: checked.id, ...(level === undefined ? {} : { level }), ...(permissions === undefined ? {} : { permissions }) };
    if (checked && !store.logins.some(login => login.id === checked.id && login.kind === checked.kind && login.account.id === checked.account.id)) {
      throw new Error(`The login '${checked.id}' changed during the check. Try again`);
    }
    return {
      ...store,
      logins: checked ? store.logins.map(login => login.id === checked.id ? checked : login) : store.logins,
      projects: { ...store.projects, [root]: { ...(store.projects[root] ?? { agents: {}, cockpit: {} }), [setting]: chosen ?? {} } },
    };
  });
}

/** The project's GitHub logins (spec 2026-12-23-github-logins). A change needs `settingsAdmin`. */
export function createGithubLoginRoutes(home: Home, capabilities: ServerCapabilitiesFn) {
  const entry = (login: GithubLogin): GithubLoginEntry => ({
    id: login.id,
    account: login.account,
    ...(login.kind === 'folder' && capabilities().settingsAdmin ? { configDir: login.configDir } : {}),
    ...(login.kind === 'github-app' ? { appId: login.appId, ...(githubAppKeyMissing(home, login.appId) ? { keyMissing: true } : {}) } : {}),
  });
  const chosen = (root: string, choice: GithubLoginChoice): GithubLoginChoiceEntry => {
    if (choice.kind === 'folder') return entry(choice.login);
    const missing = githubAppMissingPermissions(home, choice, root);
    return { ...entry(choice.login), level: choice.level, permissions: choice.permissions, ...(Object.keys(missing).length ? { missing } : {}) };
  };
  /** One setting. A login that cannot be used is the state of this setting only. Any other error is one of the full store. */
  const setting = (root: string, store: GithubLoginStore, read: typeof githubCockpitLogin): GithubLoginResponse[GithubLoginSetting] => {
    try {
      const choice = read(home, root, store);
      return choice ? chosen(root, choice) : null;
    } catch (error) {
      if (error instanceof GithubLoginSettingError) return { id: error.loginId, unusable: error.message };
      throw error;
    }
  };
  const response = (root: string): GithubLoginResponse => {
    const store = loadGithubLogins(home);
    const unfinished = capabilities().settingsAdmin ? unfinishedGithubApps(home, store) : [];
    return {
      cockpit: setting(root, store, githubCockpitLogin),
      agents: setting(root, store, githubAgentsLogin),
      logins: store.logins.map(entry),
      ...(unfinished.length ? { unfinishedApps: unfinished.map(appId => ({ appId })) } : {}),
    };
  };
  /** Why this cockpit cannot run a route that changes a login or signs with a key. */
  const refusal = (dryRun = true): { error: string; status: 400 | 403 } | undefined => {
    if (!capabilities().settingsAdmin) return { error: 'A change of the GitHub login needs settingsAdmin', status: 403 };
    if (dryRun && productEnv('DRY_RUN') === '1') return { error: 'A dry run cannot check or change a GitHub login', status: 400 };
    return undefined;
  };

  const registrations = createGithubAppRegistrations(home, (root, appId) => saveCheckedApp(home, root, appId, readGithubAppKey(home, appId)));

  return new Hono<ProjectApiEnv>()
    .get('/github/login', c => {
      try { return c.json(response(c.get('project').root)); }
      catch (error) { return c.json({ error: messageOf(error) }, 409); }
    })
    .put('/github/login', jsonZodValidator(setGithubLoginSchema), async c => {
      const input = c.req.valid('json');
      const refused = refusal(!('setting' in input && input.loginId === null));
      if (refused) return c.json({ error: refused.error }, refused.status);
      const { root } = c.get('project');
      try {
        if ('configDir' in input) await addFolder(home, root, input.configDir);
        else if ('appId' in input) await saveCheckedApp(home, root, input.appId, parseGithubAppKey(input.privateKey));
        else await chooseLogin(home, root, input);
        return c.json(response(root));
      } catch (error) { return c.json({ error: messageOf(error) }, 400); }
    })
    /** The page calls it when the user opens the form for a new App. */
    .get('/github/login/app-registrations', async c => {
      const refused = refusal();
      if (refused) return c.json({ error: refused.error }, refused.status);
      try { return c.json(await registrations.owner(c.get('project').root)); }
      catch (error) { return c.json({ error: messageOf(error) }, 400); }
    })
    .post('/github/login/app-registrations', jsonZodValidator(startGithubAppSchema), c => {
      const refused = refusal();
      if (refused) return c.json({ error: refused.error }, refused.status);
      try { return c.json(registrations.start(c.get('project').root, c.req.valid('json'))); }
      catch (error) { return c.json({ error: messageOf(error) }, 400); }
    })
    /** GitHub returns to the settings page, and the page sends what came back. HTTP 503: the same code can still work. */
    .post('/github/login/app-registrations/finish', jsonZodValidator(finishGithubAppRegistrationSchema, { message: 'This is no return from GitHub that Squawk can use' }), async c => {
      const refused = refusal();
      if (refused) return c.json({ error: refused.error }, refused.status);
      try { return c.json(await registrations.finish(c.get('project').root, c.req.valid('json'))); }
      catch (error) { return c.json({ error: messageOf(error) }, error instanceof GithubAppRetryError ? 503 : 400); }
    })
    /** The App has a key and no login, after a stop in the middle of the first save. */
    .post('/github/login/apps/:appId/finish', paramZodValidator(githubAppParamSchema), async c => {
      const refused = refusal();
      if (refused) return c.json({ error: refused.error }, refused.status);
      const { root } = c.get('project');
      const appId = Number(c.req.valid('param').appId);
      try {
        await saveCheckedApp(home, root, appId, readGithubAppKey(home, appId));
        return c.json(response(root));
      } catch (error) { return c.json({ error: messageOf(error) }, 400); }
    })
    .delete('/github/login/apps/:appId', paramZodValidator(githubAppParamSchema), c => {
      const refused = refusal();
      if (refused) return c.json({ error: refused.error }, refused.status);
      try {
        deleteGithubApp(home, Number(c.req.valid('param').appId));
        return c.json(response(c.get('project').root));
      } catch (error) { return c.json({ error: messageOf(error) }, 400); }
    })
    /** Asks GitHub each time: the page calls it when the user makes an own list of permissions. */
    .get('/github/login/apps/:appId/permissions', paramZodValidator(githubAppParamSchema), async c => {
      const refused = refusal();
      if (refused) return c.json({ error: refused.error }, refused.status);
      try {
        const permissions = await githubAppInstallationPermissions(home, Number(c.req.valid('param').appId), c.get('project').root);
        return c.json({ permissions } satisfies GithubAppPermissionsResponse);
      } catch (error) { return c.json({ error: messageOf(error) }, 400); }
    });
}
