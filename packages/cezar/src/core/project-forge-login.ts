import type { Home } from '../home/home.ts';
import type { ProjectLogins } from './forge-registry.ts';
import { githubCockpitProjectLogin } from './github-login-runtime.ts';

/** The Cockpit logins of one project. */
export function projectLogins(repoRoot: string, home: Home): ProjectLogins {
  return forge => forge.login && githubCockpitProjectLogin(repoRoot, home, forge.login);
}
