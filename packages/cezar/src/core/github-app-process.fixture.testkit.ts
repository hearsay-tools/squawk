import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveHome } from '../home/resolve.ts'; // test-home-read: uses only the injected sandbox HSQ_HOME.
import { deleteGithubApp, githubAppState, saveGithubApp, saveNewGithubAppKey } from './github-app-store.ts';
import { validLoginFolder } from './github-login-folder.ts';
import { githubLoginChoice, loadGithubLogins } from './github-logins.ts';

/** The file step before which the process stops: a rename to the file, or the removal of it. */
export type CrashStep = 'rename app-1.pem' | 'rename github-logins.json' | 'rename hosts.yml' | 'remove app-1.pem' | 'none';

const ACCOUNT = { login: 'acme[bot]', id: 987 };

function stopBefore(step: string): void {
  const [action, name] = step.split(' ');
  const stop = (path: unknown, kind: string): void => { if (kind === action && String(path).split(/[\\/]/).at(-1) === name) process.kill(process.pid, 'SIGKILL'); };
  const { renameSync, rmSync } = fs;
  fs.renameSync = (from, to) => { stop(to, 'rename'); renameSync(from, to); };
  fs.rmSync = (path, options) => { stop(path, 'remove'); rmSync(path, options); };
  syncBuiltinESMExports();
}

if (resolve(process.argv[1] ?? '') === fileURLToPath(import.meta.url)) {
  const [root, operation, step] = process.argv.slice(2) as [string, 'create' | 'save' | 'delete' | 'token', CrashStep];
  const home = resolveHome({ purpose: 'cli', env: { HSQ_HOME: root }, layout: 'split' }); // test-home-read: injected sandbox.
  stopBefore(step);
  if (operation === 'create') {
    const privateKey = fs.readFileSync(0, 'utf8');
    saveNewGithubAppKey(home, 1, privateKey);
    saveGithubApp(home, { appId: 1, privateKey, account: ACCOUNT }, githubAppState(home, 1));
  } else if (operation === 'save') saveGithubApp(home, { appId: 1, privateKey: fs.readFileSync(0, 'utf8'), account: ACCOUNT }, githubAppState(home, 1));
  else if (operation === 'delete') deleteGithubApp(home, 1);
  else {
    const repository = { host: 'github.com', owner: 'acme', repo: 'demo' };
    const expiresAt = new Date(Date.now() + 3_600_000).toISOString();
    const { configDir } = await validLoginFolder(home, githubLoginChoice(loadGithubLogins(home).logins[0]!, 'read', undefined), root, {
      environment: () => ({ env: {}, gitConfig: [] }),
      whoAmI: async () => ACCOUNT,
      app: {
        repository: () => repository,
        identify: async () => ACCOUNT,
        installation: async () => ({ id: 5, permissions: { metadata: 'read' } }),
        token: async () => ({ token: `ghs_${process.pid}`, expiresAt, permissions: { metadata: 'read' } }),
      },
    }, { choosing: false });
    process.stdout.write(configDir);
  }
}
