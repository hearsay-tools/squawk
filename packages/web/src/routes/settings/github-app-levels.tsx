import type { GithubAppLevel, GithubAppPermissions } from '@open-mercato/cezar-api-client/contract/github-login-requests'

/** `agents` is the text for the Agents login: the buttons of the cockpit use the other one. */
export const GITHUB_APP_LEVELS: ReadonlyArray<{ value: GithubAppLevel; label: string; text: string; agents?: string }> = [
  { value: 'read', label: 'Read', text: 'Reads code, issues, pull requests and checks. Push, Draft PR, Merge and comments fail.', agents: 'Reads code, issues, pull requests and checks. It cannot push, open a pull request, merge or comment.' },
  { value: 'review', label: 'Review', text: 'Also writes comments and reviews. Push, Draft PR and Merge fail.', agents: 'Also writes comments and reviews. It cannot push or merge.' },
  { value: 'contribute', label: 'Contribute', text: 'Also pushes, opens pull requests and merges. A push that changes a workflow file fails.' },
  { value: 'contribute-workflows', label: 'Contribute and workflows', text: 'As Contribute, and a push can change workflow files.' },
  { value: 'custom', label: 'Own list', text: 'Has only the permissions that you choose.' },
]

/** What the user must know before a login gets these rights. */
export function GithubAppWarnings({ permissions }: { permissions: GithubAppPermissions }) {
  return (
    <>
      {permissions.workflows === 'write' ? <p>This login can change workflow files, and a workflow can use the secrets of the repository.</p> : null}
      {permissions.contents === 'write' ? <p>GitHub has no permission to push without the right to merge. Add a branch rule on GitHub that stops this App from merging.</p> : null}
    </>
  )
}

/** GitHub's page to install an App, by the name of its account, such as `acme[bot]`. */
export const githubAppInstallUrl = (login: string): string =>
  `https://github.com/apps/${encodeURIComponent(login.replace(/\[bot\]$/, ''))}/installations/new`
