import { isAbsolute } from 'node:path';
import { Hono } from 'hono';
import { setGithubLoginSchema, type GithubLoginResponse, type SetGithubLoginInput } from '@open-mercato/cezar-contract/github-login-requests';
import { identifyGithubLoginFolder, projectForgeLogin } from '../core/github-login-runtime.ts';
import { githubAgentsLogin, githubCockpitLogin, githubLoginPath, loadGithubLogins, mergeWriteGithubLogins, type GithubLogin, type GithubLoginStore } from '../core/github-logins.ts';
import { productEnv } from '../core/product-env.ts';
import type { Home } from '../home/home.ts';
import { expandTilde } from '../paths.ts';
import { jsonZodValidator } from './validators.ts';
import type { ProjectApiEnv, ServerCapabilitiesFn } from './server-types.ts';

const messageOf = (error: unknown): string => error instanceof Error ? error.message : String(error);

/** An id for a new login: its GitHub name, with a number when another folder has that id. */
function newLoginId(store: GithubLoginStore, account: string): string {
  const base = account.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 58) || 'login';
  const taken = new Set(store.logins.map(login => login.id));
  for (let n = 1; ; n += 1) {
    const id = n === 1 ? base : `${base}-${n}`;
    if (!taken.has(id)) return id;
  }
}

/** The project's GitHub logins (spec 2026-12-23-github-logins). A change needs `settingsAdmin`. */
export function createGithubLoginRoutes(home: Home, capabilities: ServerCapabilitiesFn) {
  const response = (root: string): GithubLoginResponse => {
    const entry = ({ id, account, configDir }: GithubLogin) => ({ id, account, ...(capabilities().settingsAdmin ? { configDir } : {}) });
    const cockpit = githubCockpitLogin(home, root);
    const agents = githubAgentsLogin(home, root);
    return { cockpit: cockpit ? entry(cockpit) : null, agents: agents ? entry(agents) : null, logins: loadGithubLogins(home).logins.map(entry) };
  };
  /** The checked login: a folder that is new to the store gets an id at the write. */
  const checkedLogin = async (root: string, input: SetGithubLoginInput): Promise<{ configDir: string; account: GithubLogin['account'] }> => {
    const saved = 'setting' in input ? loadGithubLogins(home).logins.find(login => login.id === input.loginId) : undefined;
    if ('setting' in input && !saved) throw new Error(`There is no saved GitHub login '${input.loginId}'`);
    const configDir = 'configDir' in input ? input.configDir : saved!.configDir;
    const folder = saved ? githubLoginPath(saved) : expandTilde(configDir);
    if (!isAbsolute(folder)) throw new Error('The folder of a GitHub login must be an absolute path or start with ~/');
    const support = projectForgeLogin(root, folder);
    const account = await identifyGithubLoginFolder(support, folder);
    if (saved && account.id !== saved.account.id) throw new Error(`The login '${saved.id}' is saved for ${saved.account.login}, but GitHub answered as ${account.login}`);
    return { configDir, account };
  };

  return new Hono<ProjectApiEnv>()
    .get('/github/login', c => {
      try { return c.json(response(c.get('project').root)); }
      catch (error) { return c.json({ error: messageOf(error) }, 409); }
    })
    .put('/github/login', jsonZodValidator(setGithubLoginSchema), async c => {
      if (!capabilities().settingsAdmin) return c.json({ error: 'A change of the GitHub login needs settingsAdmin' }, 403);
      const { root } = c.get('project');
      const input = c.req.valid('json');
      const toHost = 'setting' in input && input.loginId === null;
      if (!toHost && productEnv('DRY_RUN') === '1') return c.json({ error: 'A dry run cannot check a GitHub login' }, 400);
      try {
        const checked = toHost ? undefined : await checkedLogin(root, input);
        await mergeWriteGithubLogins(home, store => {
          const project = store.projects[root] ?? { agents: {}, cockpit: {} };
          const choose = (login?: string) => 'setting' in input
            ? { ...store.projects, [root]: { ...project, [input.setting]: login === undefined ? {} : { ...project[input.setting], login } } }
            : store.projects;
          if (!checked) return { ...store, projects: choose() };
          // A folder that now holds another account is a new login. A project keeps the one it chose, which Squawk then refuses to use.
          const known = store.logins.find(login => 'setting' in input ? login.id === input.loginId
            : login.account.id === checked.account.id && expandTilde(login.configDir) === expandTilde(checked.configDir));
          const id = known?.id ?? newLoginId(store, checked.account.login);
          const login: GithubLogin = { ...known, id, kind: 'folder', configDir: checked.configDir, account: checked.account };
          return {
            ...store,
            logins: known ? store.logins.map(entry => entry.id === id ? login : entry) : [...store.logins, login],
            projects: choose(id),
          };
        });
        return c.json(response(root));
      } catch (error) { return c.json({ error: messageOf(error) }, 400); }
    });
}
