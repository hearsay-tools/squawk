/**
 * New GitHub Apps on their way (spec 2026-12-23-github-logins). The user confirms the App on GitHub,
 * and GitHub sends the browser back with a code and the `state` that this file made. The states live in
 * memory only: after a restart, the user gets an error that names the way out.
 */
import { randomBytes } from 'node:crypto';
import type { FinishGithubAppRegistrationInput, FinishGithubAppRegistrationResponse, GithubAppOwnerResponse, StartGithubAppInput, StartGithubAppResponse } from '@open-mercato/cezar-contract/github-login-requests';
import type { ForgeAppRegistration, ForgeRemote } from '../core/forge-registry.ts';
import { githubAppLevelPermissions } from '../core/github-app-levels.ts';
import { parseGithubAppKey, saveNewGithubAppKey } from '../core/github-app-store.ts';
import { githubAppProject, githubAppSupport } from '../core/github-login-folder.ts';
import { loadGithubLogins } from '../core/github-logins.ts';
import { githubRequestGateFor } from '../core/github-request-gate.ts';
import type { Home } from '../home/home.ts';

/** GitHub gives the same time for all steps. */
const LIFETIME_MS = 60 * 60 * 1000;
/** For one project. The oldest goes first. */
const MAX_OPEN = 8;
const WAY_OUT = 'If GitHub made the App, delete it there. Or make a private key for it there and add it as an existing App below';

/** The same code can still work, so the page offers to try again. */
export class GithubAppRetryError extends Error {}

interface Registration {
  readonly root: string;
  readonly until: number;
  /** Set while GitHub is asked, and after its answer: the same return a second time gets the same result. */
  result?: Promise<FinishGithubAppRegistrationResponse> | undefined;
}

const messageOf = (error: unknown): string => error instanceof Error ? error.message : String(error);
const nameOf = ({ owner, repo }: ForgeRemote): string => `${owner}/${repo}`;

/** The requests of a new App. It has no login yet, so they share a gate of their own. */
const ask = <T>(request: () => Promise<T>): Promise<T> => githubRequestGateFor('github-app-registration').run(request, { priority: 'interactive', whenPaused: 'throw' });

function projectOf(root: string): { registration: ForgeAppRegistration; repository: ForgeRemote } {
  const { app: { registration }, repository } = githubAppProject(root, githubAppSupport(root));
  if (!registration) throw new Error('Squawk cannot create an App for this repository');
  return { registration, repository };
}

/** `saveLogin` asks GitHub for the account of an App whose key is saved, and saves its login. It answers the name of the account. */
export function createGithubAppRegistrations(home: Home, saveLogin: (root: string, appId: number) => Promise<string>) {
  const open = new Map<string, Registration>();

  function removeOld(root: string): void {
    const now = Date.now();
    for (const [state, { until }] of open) if (until <= now) open.delete(state);
    const own = [...open].filter(([, entry]) => entry.root === root);
    for (const [state] of own.slice(0, Math.max(0, own.length - MAX_OPEN))) open.delete(state);
  }

  async function complete(root: string, code: string): Promise<FinishGithubAppRegistrationResponse> {
    let created: Awaited<ReturnType<ForgeAppRegistration['exchange']>>;
    let repository: ForgeRemote;
    try {
      const project = projectOf(root);
      repository = project.repository;
      // The code works once, so first find out that the store can take the App.
      loadGithubLogins(home);
      created = await ask(() => project.registration.exchange(code));
    } catch (error) { throw new GithubAppRetryError(`Squawk did not get the key of the new App: ${messageOf(error)}`, { cause: error }); }
    if (!created) throw new Error(`GitHub did not give the key of the new App: the return was used before, or it is older than one hour. ${WAY_OUT}`);
    const { appId, privateKey, owner } = created;
    try { saveNewGithubAppKey(home, appId, parseGithubAppKey(privateKey)); } catch (error) {
      throw new Error(`GitHub made the App ${appId}, but Squawk could not save its key: ${messageOf(error)}. Make a new private key for the App on GitHub and add it as an existing App below, or delete the App there`, { cause: error });
    }
    let login: string;
    try { login = await saveLogin(root, appId); } catch (error) {
      throw new Error(`The key of the new App ${appId} is saved, but its login is not: ${messageOf(error)}. Use Finish in the list of GitHub Apps`, { cause: error });
    }
    return { appId, login, ...(owner === undefined ? {} : { owner }), repository: nameOf(repository) };
  }

  return {
    /** Whose repository the App is for. GitHub is asked what the owner is; without an answer the user knows it. */
    async owner(root: string): Promise<GithubAppOwnerResponse> {
      const { registration, repository } = projectOf(root);
      const ownerType = await ask(() => registration.accountType(repository.owner)).catch(() => undefined);
      return { owner: repository.owner, repository: nameOf(repository), ...(ownerType ? { ownerType } : {}) };
    },
    start(root: string, { name, organization, level }: StartGithubAppInput): StartGithubAppResponse {
      const { registration } = projectOf(root);
      const state = randomBytes(32).toString('base64url');
      open.set(state, { root, until: Date.now() + LIFETIME_MS });
      removeOld(root);
      return registration.form({ name, organization, permissions: githubAppLevelPermissions(level), state });
    },
    async finish(root: string, { code, state }: FinishGithubAppRegistrationInput): Promise<FinishGithubAppRegistrationResponse> {
      removeOld(root);
      const entry = open.get(state);
      if (entry?.root !== root) throw new Error(`Squawk has no open request for this App: it did not start here, it is older than one hour, or Squawk restarted. ${WAY_OUT}`);
      entry.result ??= complete(root, code).catch((error: unknown) => {
        if (error instanceof GithubAppRetryError) entry.result = undefined;
        throw error;
      });
      return entry.result;
    },
  };
}
