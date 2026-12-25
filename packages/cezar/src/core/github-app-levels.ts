import type { GithubAppLevel, GithubAppPermissions } from '@open-mercato/cezar-contract/github-login-requests';

const READ: GithubAppPermissions = { metadata: 'read', contents: 'read', pull_requests: 'read', issues: 'read', checks: 'read', statuses: 'read', actions: 'read' };
const REVIEW: GithubAppPermissions = { ...READ, pull_requests: 'write', issues: 'write' };
const CONTRIBUTE: GithubAppPermissions = { ...REVIEW, contents: 'write' };

/** What each level asks GitHub for. A project saves the name of its level, so a change here applies to it. */
const LEVELS: Readonly<Record<Exclude<GithubAppLevel, 'custom'>, GithubAppPermissions>> = {
  read: READ,
  review: REVIEW,
  contribute: CONTRIBUTE,
  // A level of its own: a workflow can use the secrets of the repository.
  'contribute-workflows': { ...CONTRIBUTE, workflows: 'write' },
};

const ACCESS = ['read', 'write', 'admin'] as const;

/** The permissions of a level. GitHub adds `metadata` to each App that can reach a repository. */
export function githubAppLevelPermissions(level: GithubAppLevel, own: GithubAppPermissions = {}): GithubAppPermissions {
  return level === 'custom' ? { metadata: 'read', ...own } : LEVELS[level];
}

/** The part of `asked` that `available` has, and the rest. GitHub refuses a token request for more than the App has. */
export function availableGithubAppPermissions(asked: GithubAppPermissions, available: GithubAppPermissions): { granted: GithubAppPermissions; missing: GithubAppPermissions } {
  const granted: GithubAppPermissions = {};
  const missing: GithubAppPermissions = {};
  for (const [name, access] of Object.entries(asked)) {
    const has = available[name];
    if (has !== undefined) granted[name] = ACCESS[Math.min(ACCESS.indexOf(access), ACCESS.indexOf(has))]!;
    if (granted[name] !== access) missing[name] = access;
  }
  return { granted, missing };
}

/** One spelling for each set of permissions, for a hash. */
export function sortedGithubAppPermissions(permissions: GithubAppPermissions): Array<[string, string]> {
  return Object.entries(permissions).sort(([a], [b]) => (a < b ? -1 : 1));
}

/** Permissions as text for an error: `checks (read), pull requests (write)`. */
export function githubAppPermissionNames(permissions: GithubAppPermissions): string {
  return sortedGithubAppPermissions(permissions).map(([name, access]) => `${name.replaceAll('_', ' ')} (${access})`).join(', ');
}
