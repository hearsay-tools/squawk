# GitHub logins for the cockpit and for agents
Status: done

Product feature. How one repository uses it is that repository's own decision and is not part of this
spec. It combines two explorations of 2026-12-23: git identities (task `5988e796`) and review threads
(task `bafb0539`). Written in task `6d6f99bd`. Builds on
[ADR 0011](../../docs/adr/0011-separate-account-storage-and-bindings.md),
[ADR 0055](../../docs/adr/0055-grant-remote-settings-administration-from-the-host.md) and
[ADR 0074](../../docs/adr/0074-put-the-git-forge-behind-the-plugin-api.md).

## Goal

Before this work, Squawk and its agents used one GitHub login: the login of the host. GitHub could not tell
the user from an agent, and an agent had every right that the user had.

Each project has two settings:

| Setting | Used when | Default |
| --- | --- | --- |
| **Cockpit login** | The user clicks in the cockpit; a cockpit feature runs; Squawk reads lists, checks and pull requests | The host login |
| **Agents login** | An agent acts on its own: a session runs `git` or `gh`, or Squawk saves the session's work | The host login |

The user chooses each login and decides what it may do. Squawk does not choose for them: agents can have
the host login, a read-only login or one that merges. A setting that is not set means the host login, so a
project with no settings works as before.

## Out of scope

- **A Squawk list of allowed GitHub actions.** An agent holds its token and can call GitHub directly, so
  Squawk could not enforce such a list. GitHub enforces the permissions of the login.
- **A security boundary on the host.** Agents run as the same OS user as Squawk and can look for the
  host login. They can also call the local cockpit API, which treats a local request without a session
  credential as the user. An agent can also start a task, or create an automation, with the **Auto-merge PR**
  switch on, and the cockpit then merges with the Cockpit login. The same is possible with the host
  login. The settings page says that the Agents login limits what an agent does with its own login, and that
  it does not lock the agent in.
- **Plugin installs and the plugin marketplace.** Their own task decides them.
- **A login for each person who uses one cockpit.** The Cockpit login belongs to the project.
- **Forges other than GitHub.** The forge definition gets the optional members; only GitHub fills them.
- **Logins for a remote that chooses its own login:** an SSH host alias (`git@github-work:`), or an HTTPS fetch or
  push URL with a user name or password in it. Such a project works only with both settings at the host login.
  Squawk refuses a login for it and names the remote, without the password. The same applies when the host's Git
  config sends the address to SSH (`insteadOf`, `pushInsteadOf`), when `~/.netrc` has a login for GitHub or a `default` one,
  and when an `http.extraheader` is saved for the repository or its owner: `git` uses that one before it asks the
  login's credential helper.

## Done when

- **Outcome:** with two logins set, GitHub shows the Agents login on the commits, pushes, pull requests and
  comments that an agent makes, and the Cockpit login on each action that the user clicks: Commit, Push,
  Draft PR and Merge.
- **Proof:** a live task in a test repository, with one App token replaced during the session. The plan
  named an e2e test for the login of each action in the [table of actions](#who-uses-which-login). Integration tests
  with a fake `gh` show it instead.
- **Failure:** when GitHub answers with another login than the one set, the action does not run and the
  error names both. Squawk never uses the host login in its place.

## Evidence

Live tests on 2026-12-23 and 2026-12-24 with a GitHub App, in
[hearsay-tools/cezar-queue-lab-7163ffa5#3](https://github.com/hearsay-tools/cezar-queue-lab-7163ffa5/pull/3),
with `gh` 2.100.0. A private `GH_CONFIG_DIR` held the login, and `GH_TOKEN` was empty.

**A login folder is enough.** `gh` and `git` pushed, opened a pull request, commented and resolved a thread
as the App. After the token in the folder was replaced and the old one revoked, the next push worked.

**One App can have different limits.** GitHub accepts a request for a token with fewer permissions than the App has:

| Token | Read the pull request | Comment | Resolve a thread | Create a branch |
| --- | --- | --- | --- | --- |
| Read | yes | refused | refused | refused |
| Review: pull requests and issues | yes | yes | yes | refused |
| Contribute: contents too | yes | yes | yes | yes |

A request for a permission that the App does not have is refused.

**Traps that the design must cover:**

1. A proxy that adds credentials replaces the login without an error. The App's own token arrived as the
   host user. With the GitHub hosts in `NO_PROXY`, GitHub saw the App.
2. `credential.https://github.com.username` in the global Git config stops `gh auth git-credential` from
   giving a password for another login.
3. `GIT_AUTHOR_NAME` overrides `git -c user.name` and breaks tests that make commits. An
   `includeIf.gitdir:<git dir>.path` entry in `GIT_CONFIG_*` sets the author for the checkout and its
   worktrees only.
4. A password in the URL of a remote wins over `gh auth git-credential`. A user name alone in the URL stops it
   from giving a password.
5. `gh api user` answers HTTP 403 for an App. The GraphQL query `viewer { login }` works. The `permissions`
   field of the repository is all `false` for an App, so it cannot show what the login may do.

The code before this work (`0554cde5c`, paths under `packages/cezar/src/`):

- `core/agent-env.ts` passed `GH_TOKEN`, `GITHUB_TOKEN`, `GH_CONFIG_DIR` and the proxy variables to every session.
- `workflows/run/launch-context.ts` (`launchParts`) was the one place that both launch sites used.
- `core/launch-registry.ts` skipped a launch part that throws, so a login could not be a launch part.
- `features/github/github-create-pr.ts`, `features/automations/github-poller.ts`, `features/github/ci-wait/github.ts`
  and the definition-level reads in `features/github/github-forge.ts` started `gh` without a project's login.
- `features/github/github-cli.ts` put a hash of the token in the cache key, and `core/github-request-gate.ts`
  paused every GitHub request after one rate-limit reply.
- `core/secret-redaction.ts` did not match the new App token format, `ghs_<app id>_<JWT>`.

## Decisions

| # | Decision | Reason |
| --- | --- | --- |
| 1 | Two logins for each project, both optional (owner, 2026-12-24) | The user decides. The default in every project is the host login. No other login can be the default for all projects, because an App works only where it is installed |
| 2 | A login is a `gh` config folder | It works for an App, a second user account and a token, and it can change during a session. ADR 0011 uses the same idea for agent accounts |
| 3 | The permissions of the login are the limit | GitHub enforces them on every path. Squawk adds no second list |
| 4 | Squawk asks GitHub who the login is before it uses it | This is the only check that finds a proxy that replaces the token |
| 5 | A set login that fails stops the action | A silent return to the host login would give an agent more rights than the user chose |
| 6 | The **Auto-merge PR** switch always uses the Cockpit login (owner, 2026-12-24) | It is a cockpit feature, and the cockpit does the merge. Squawk does not record who turned it on |
| 7 | A click in the cockpit uses the Cockpit login, on a card, a button or a menu. An agent that acts on its own uses the Agents login (owner, 2026-12-24) | The one who acts is the one GitHub shows. The user can publish the work of an agent that may not push |
| 8 | GitHub App support ships with Squawk, in the bundled GitHub feature (owner, 2026-12-24) | The host login is the working default, so the feature needs no configuration. `VISION.md` principle 1 moves a feature out only when it cannot work without configuration |

### Who uses which login

| Action | Login |
| --- | --- |
| `git` and `gh` in a session, including workers | Agents |
| Autosave (commit author only) | Agents |
| Commit, Push and Draft PR buttons on a task | Cockpit |
| Merge card and merge button | Cockpit |
| Squawk's **Auto-merge PR** switch, after Done | Cockpit |
| `gh pr merge --auto` in a session | Agents |
| Pull in the project checkout | Cockpit |
| Issue and pull request lists, checks, waits, automation polling | Cockpit |
| Clone or create a project; pages that belong to no project | Host |

The Commit button makes the commit with the Cockpit login as its author. Push and Draft PR do not change the
author of commits that exist. GitHub does not let the author of a pull request approve it, so the user cannot
approve a pull request that they opened with the Draft PR button. An agent that opens it in its session
leaves the approval to the user.

## Plan

### Slice 1: the Agents login

Done in hearsay-tools/squawk#5816.

**Store.** `<config>/github-logins.json`, mode 0600, through `HomeStore`. It holds paths and the GitHub account
that answered when the user added the login, never a token:

```json
{
  "version": 1,
  "logins": [
    { "id": "acme-agent", "kind": "folder", "configDir": "~/.config/gh-acme-agent", "account": { "login": "acme-bot", "id": 1234 } }
  ],
  "projects": { "/repos/acme": { "agents": { "login": "acme-agent" } } }
}
```

Reads and writes follow `workspace/agent-accounts.ts`, except for one rule: a corrupt file, or a project
that names a missing login, is an error for that login. It does not mean "host login". The settings page still opens
when a setting names a login that Squawk cannot use, and each setting can be repaired alone. Only a file that cannot be
read is an error for the full page.

**Forge members.** `ForgeDefinition` has an optional `login` member, which the GitHub feature implements:

- `environment(configDir, route, base)` returns the variables and the Git config entries below. Core adds the author
  entries, puts all entries after those of `base`, and removes variables.
- `whoAmI(environment)` returns the login and the numeric id.

| Variable | Value |
| --- | --- |
| `GH_CONFIG_DIR` | The login's folder |
| `GH_TOKEN`, `GITHUB_TOKEN`, `GH_HOST` | Empty, which `gh` reads as not set |
| `GIT_CONFIG_*`, added after any that the session has | An empty `credential.helper`, then `!gh auth git-credential`; `credential.https://github.com.username`; an empty `http.https://github.com/.extraheader`, which removes a saved `Authorization` header; HTTPS in place of `git@github.com:` and `ssh://git@github.com/`; the `includeIf` entries for the author, with commit signing off |
| `GIT_AUTHOR_*`, `GIT_COMMITTER_*` | Removed, because they win over the `includeIf` entries. This also applies to the Commit button and to host variables that a project passes to its sessions |
| `NO_PROXY`, `no_proxy` | The host value plus the GitHub hosts, only for the `direct` route |
| `HSQ_AGENTS_LOGIN` | `1`, from core, only in a session with an Agents login. A shell start file can ask for it, and then leave the login alone |

The commit author is `<login> <id+login@users.noreply.github.com>`, from `whoAmI`.
Squawk sets it as `user.*`, `author.*` and `committer.*`, because Git takes the last two before `user.*`, in whichever
file they are. So `git -c user.name=X commit` in the project keeps the login as the author; `--author` and
`-c author.name=X` change it.

**Check and route.** Squawk calls `whoAmI` with the host's network settings. If GitHub answers with
another account than the store names, Squawk tries again on the `direct` route and keeps the route that
gives the right account. The result stays in memory for one hour and belongs to one token: Squawk keeps a hash of the
token with it, and checks again when the folder holds another token. With no result for the token, a launch or
an action does not start.

Squawk checks at launch and before each of its own actions. It cannot check each `gh` or `git` call that an agent
makes. If someone puts the token of another account in the folder while a session runs, the session uses it until
its next launch, which then fails.

**Callers.** `launchParts` resolves the login before `resolveLaunchParts` and adds its variables last.
Autosave gets the author only, so a token failure never blocks a save. When a launch stops on its login, the save has the
author of the task's last launch, or else the account that the setting names. When Squawk cannot read either, the author
is `squawk <squawk@local>` and the task shows a warning, so the save never credits the host.

**Runners.** Codex and Claude Code can change the variables of their commands. Before the first message Squawk checks their
settings, and for Codex also the shell start files. It puts the login back where it can, and stops the launch where it
cannot; see [Login cases](#login-cases).
The runner gets the names of the variables, not their values, so no value is in an error or an event.
Done in hearsay-tools/squawk#5874, hearsay-tools/squawk#5963 and hearsay-tools/squawk#5964.

**Settings.** The project's GitHub settings show the login of each setting. "Add a login" takes a folder path
and shows the name that GitHub returns. When that name is not the user in the folder's `hosts.yml`, a proxy can have
replaced the token, so Squawk saves the account of the `direct` route or refuses the folder. Writes need `settingsAdmin`. A task shows its login when it is not the
host login.

**The command that makes a login folder.** The token must be in the folder's `hosts.yml`. By default `gh auth login`
puts it in the keyring of the system, which all folders share, and it refuses to run when `GH_TOKEN` or `GITHUB_TOKEN`
is set. Squawk refuses a folder without a token and shows this command:

```sh
GH_TOKEN= GITHUB_TOKEN= GH_CONFIG_DIR=<folder> gh auth login --insecure-storage
```

**Redaction.** `core/secret-redaction.ts` matches the new App token.

### Slice 2: the Cockpit login

Done in hearsay-tools/squawk#5887.

- `ForgeDefinition.open` and the definition-level reads take the project's login. Every `gh` call outside a
  session goes through one helper that needs a login, and `scripts/check-github-execution-sites.mjs` refuses
  a direct call.
- A `gh` call takes the token from the login's folder and names the repository. So the check that the remote
  chooses its own login applies to `git` actions only.
- The Commit, Push and Draft PR buttons (`server/git-changes.ts`, `server/draft-pr.ts`) and Pull
  (`server/repo-pull.ts`) use the project's Cockpit login for `git` and `gh`. Push and Pull check the remote that
  `git` uses for the branch, which can be another one than `origin`, with the
  Git settings of the checkout where it runs. A branch that names an address in place of a remote is refused.
  When the setting changes during the push of a Draft PR, Squawk opens no pull request.
- The save that Draft PR makes before the push is an autosave, so it has the autosave author of Slice 1.
- "Add a login" saves the login and selects nothing. The user then chooses it in one or both settings. An id that a
  setting of any project still names counts as taken, so a project never uses a new folder that nobody chose.
- The cache key of a folder login keeps the token hash, read from the login's folder. A new token
  starts a new cache, so data from an earlier token is never shown. A rate-limit pause applies to one login;
  the limit on parallel requests stays global.
- "Assigned to me" and "Mine" filters mean the Cockpit login. GitHub cannot assign issues to an App, so for an
  App "Assigned to me" says so. "Mine" shows the App's pull requests.

### Slice 3: GitHub App logins

This slice adds the login kind `github-app` to the bundled GitHub feature. Slices 1 and 2 work without it, with a
folder that the user made with the command in Slice 1.

It came in three pull requests:

1. An App login for the **cockpit** only: the form for an App ID and key, levels, tokens, Finish, Delete and the
   clean-up at start. Done in hearsay-tools/squawk#5932.
2. The same login for **agents**, with the timer of a session and the rule for a refused token.
   Done in hearsay-tools/squawk#5942.
3. Create the App from the cockpit. Done in hearsay-tools/squawk#5944.

- **Create the App from the cockpit.** The browser posts a manifest to GitHub, the user clicks Create there, and
  Squawk exchanges the code that comes back for the App ID and the key. The user copies no file. A form for an existing
  App ID and key stays as the second way.
  - **Manifest.** A private App with the permissions of a level (Contribute at first, no own list), no webhook, no events
    and no user authorization. Its page is the public page of Squawk. A private App works only on the account that owns
    it, so the form names the owner of the repository and starts with it, and the page warns when the App has another one.
  - **Return.** GitHub returns to the settings page, never to an API route, so a GET changes nothing. `redirect_url` is the
    origin and the path of the page, without query and fragment. The page takes the code and the state out of its address
    before the router starts, because the browser saves page addresses. It sends both in a `POST` that needs `settingsAdmin`.
  - **State.** 32 random bytes, in the memory of the server, for one project, for one hour, at most eight for a
    project. Squawk checks it before a request to GitHub. The same return again gets the same result.
  - **Answers of GitHub.** HTTP 201, 404 and 422 end the code. After any other answer, or none, the code can still work, so the page
    offers to try again.
  - **Secrets.** The code gives the key, so no error repeats it or the text of GitHub's answer. Squawk drops
    `client_secret` and `webhook_secret` when it reads the answer.
  - **Order.** The key gets its file before the next request. The account of the App and the login come after it, as in Finish.
  - **Installation.** The page links to GitHub, where the user installs the App in another tab. After a click on the link,
    the page reads the permissions of the installation each time the user comes back, until GitHub has one. It asks
    nothing before the click, and nothing for an App of another owner. The list of Apps makes no such request, so its
    link has a label that is true before and after the installation.
  - **Remote host.** The routes run on the host of the project, so the state and the key are there. The page accepts only an
    address on `github.com` for the form.
- **Add an App again** to replace its key. `GET /app` must return the App ID that the user typed before Squawk writes
  anything, so a wrong key never replaces a working one. Squawk takes RSA keys only. The error for an invalid key has
  a fixed text and repeats no part of the input.
- **Pick a level for each project and setting.** Squawk requests a token with only those permissions, for only that
  repository. The store has the name of the level (`custom` for an own list, with its permissions). The first level of
  an App is Read. An App without a level, and a folder login with one, are errors. A change to another login removes it.

  | Level | Permissions |
  | --- | --- |
  | **Read** (`read`) | `metadata`, `contents`, `pull_requests`, `issues`, `checks`, `statuses`, `actions`: read |
  | **Review** (`review`) | Read, and `pull_requests`, `issues`: write |
  | **Contribute** (`contribute`) | Review, and `contents`: write |
  | **Contribute and workflows** (`contribute-workflows`) | Contribute, and `workflows`: write |
  | **Own list** (`custom`) | What the user chooses from the permissions that the App has in this repository |

- **Workflow files** have a level of their own, because a workflow can use the secrets of the repository. The page says
  so. With Contribute, GitHub refuses a push that changes a workflow file.
- **Classic branch protection.** Squawk needs `administration: read` to read it before a merge. No level has it. The
  merge error names it, and an own list can add it. Rulesets need only `metadata`.
- **An App that lacks a permission of the level.** Squawk asks for the permissions of the installation on the project's
  repository. It refuses the choice and names the permission. It gets a new token before it saves the choice, so the
  setting stays as it was when GitHub refuses. The page keeps the refused App selected as not saved and shows the
  level, so the user can choose another level or an own list. When a permission goes away later, the next token has
  the rest, and the settings show what is missing. With no permission left, Squawk asks for no token: GitHub reads a
  request without permissions as one for all that the App has.
- **Merge rights.** GitHub has no permission to push without the right to merge. Each level with `contents: write` says
  that a branch rule must prevent a merge.
- **Repository.** A token is for the repository of `origin`, as Git resolves it with included files and `insteadOf`
  rules. The token and `gh` read one record of the project's remote, so they always name the same repository. A change in
  the config of the project counts at once. A change in an included or global file counts from the next action. Without a
  record, Squawk asks Git first. While Git fails, the last answer counts for both. When there is none, or the config
  names another remote, both stop, and the error says that Git failed. When a `git` action finds another address, Squawk
  asks Git again. When the remote of the action really is another repository, Squawk stops before it asks for a token or
  runs `git`, and names the reason.
- **A change during an action.** When the login or its level changes while Squawk checks the login for a `gh` call or a
  `git` action, the action stops before it starts, and the error says to try again. So it never uses a right that the
  user removed in that time. A launch checks the new setting once, and stops when it changes again.
- **Key and tokens.** The key is `<config>/github-apps/app-<App ID>.pem`, mode 0600. No HTTP route returns it, and `hsq backup` leaves
  it out. Squawk changes the key file and the login record in one transaction under the lock of the home. All requests to
  GitHub come before it, and it checks again that the App is still in the state on which the user decided. Tokens go to
  a private login folder under `<data>/github-app-tokens/`, one for each App, repository and set of permissions.
  `<config>` and `<data>` can be one folder, so keys and tokens have different folder names. A comment in `hosts.yml`
  holds the time when the token expires and the permissions that GitHub granted.
- **When Squawk gets a token.** One function returns the folder with a token that is valid for at least 10 more
  minutes. It gets a new token when the saved one has less time left or its expiry time is missing, and once more when
  the check of the account gets HTTP 401. A passed check belongs to one token. Every cockpit
  action, poll, auto-merge and launch calls it before `gh`, so it works with no session and after a restart. It writes
  `hosts.yml` with a rename. Two processes can do this at the same time: a new token does not end an earlier one.
- **The timer of a session.** The process that runs a session looks at its token each minute until the session ends.
  Sessions with one token folder share the timer. A run reads one file. It asks GitHub for a new token when the saved one
  has less than 10 minutes left, and it makes the check of the account when the last one is 9 minutes old, because Squawk does not see the calls
  of an agent. HTTP 401 gives a new token; a check without an answer changes nothing. The timer keeps the App, the
  permissions and the repository of the launch. It never starts `git` and never uses a later setting. A folder login and
  a project with no setting have no timer. A process that outlives its session (`hsq job start`) has none either, so its
  token ends after 9 to 60 minutes.
- **When GitHub refuses the token of a cockpit call.** Squawk tests the token that the call used with `whoAmI`. For
  `gh`, a read or a write, it does so only when the call ended by itself and its own stderr has `HTTP 401`. For `git` it does so
  after each call that failed by itself, because Git can report a refused token without the HTTP status. When `whoAmI`
  gets HTTP 401, Squawk gets a new token and repeats the call once. GitHub did nothing for a refused call, so this is
  safe for a write. The login, the level and the repository must still be the same, and a write asks its permission
  again. In all other cases Squawk shows the first error. No new token is an error for that login. Calls that
  fail together share one test and one new token. A folder login shows the first error without a test.
- **A folder always has a token.** `gh` with no token in `hosts.yml` reads the keyring of the system, also without a user
  name, and gets the host login. So Squawk never removes a token folder: Delete and the clean-up put a token in it that GitHub
  refuses.
- **Cache key.** An App token changes each hour, so its hash would empty the cache each hour. The key holds the
  login id, the repository and the permissions that GitHub granted with the token. A changed level or a
  permission removed on GitHub starts a new cache. Without a token, the key holds the permissions of the level.
- **Requests.** `gh` cannot send a JWT without showing it in the list of processes, so
  `features/github/github-app.ts` sends these requests itself. It uses the network settings of the host first, and goes
  around the proxy once when the answer is HTTP 401. `scripts/check-github-execution-sites.mjs` lists each file that names
  the address of GitHub's API.
- **Access.** Adding, finishing or deleting an App, reading its permissions and changing a level need `settingsAdmin`. In
  a dry run these routes sign nothing and send nothing.

## Case tables

No run state or lock changes. Slices 1 and 2 have one write for each change. Slice 3 has transitions with more
than one write; see [Crash consistency](#crash-consistency-slice-3).

### Login cases

| Case | Agents login, at launch | Cockpit login, at each action |
| --- | --- | --- |
| Not set | Host login, no extra request | Host login, no extra request |
| GitHub returns the right login | The session starts | The action runs |
| GitHub returns another login on both routes | The launch fails and names both | The action fails and names both |
| A remote [chooses its own login](#out-of-scope) | Settings refuse the login. If the remote changed later, the launch fails and names the remote | Settings refuse the login. If the remote changed later, a `git` action fails and names the remote. A `gh` call runs, because it takes the token from the login's folder |
| The setting names a login that is gone, an App without a level, a folder login with a level, or an own list that does not fit the level | The launch fails and gives the reason. The settings show it at this setting and name no login as the present one. Any choice repairs it, also while the other setting is bad | The action fails and gives the reason. The settings do the same |
| HTTP 401, folder missing, no token in the folder's `hosts.yml`, or store corrupt | The launch fails and names the login | GitHub pages show "unavailable" with the reason |
| GitHub unreachable, rate limited or HTTP 5xx, and this token passed the check in the last hour | The session starts on the route of that check | Cached data or an error |
| The same, with no check of this token in the last hour | The launch fails and names the login and the reason | Cached data for the same token, or an error. No write runs |
| The login lacks a permission | GitHub refuses the call, and the agent sees the error | The cockpit shows GitHub's error |
| A setting of Codex removes or replaces the login's variables | The thread config of the session puts them back. The launch fails and names the setting when a managed file wins over that config, when `set` changes the route to GitHub, or when the project has such a setting and Codex has not decided if it trusts the project | Not used |
| A start file of the shell changes the login, its author or the route to GitHub (Codex) | The launch fails and names the variable, never its value. It also fails when the login files give no answer in 30 seconds or end the shell. `HSQ_AGENTS_LOGIN` lets a start file leave these variables alone | Not used |
| A setting of Claude Code, or a start file of the shell, removes or replaces the login's variables | A program that Squawk names in `CLAUDE_CODE_SHELL_PREFIX` sets them again for each command. The launch fails and names the setting when another `CLAUDE_CODE_SHELL_PREFIX` is set, or when `env` changes the route to GitHub | Not used |
| Setting changed | Applies at the next launch, Continue or worker | Applies at the next action |
| Token replaced or expired during a session | The next call uses the new token, or fails with HTTP 401. Another account is found at the next launch | Squawk checks the new token first. Another account, or an expired token, stops the action |
| GitHub refuses a saved App token before it expires (slice 3) | A launch gets a new token. In a session, the agent's calls fail with HTTP 401 for at most 10 minutes, then the session has a new token | Squawk gets a new token and repeats the call once |
| An App token cannot be renewed (slice 3) | A launch with no valid token fails. A session keeps the saved token, tries again each minute, and shows one warning and one note when it has a new token. After the token expires, GitHub calls fail with HTTP 401 | The saved token works until it expires. Then the action fails and names the login |
| App deleted while a session runs (slice 3) | GitHub calls fail with HTTP 401 and the task shows the warning. Never the host login. The same App, added again, gives the session a new token | Delete is refused while a setting names the App |
| Remote host | Each host reads its own store (ADR 0077) | Same |
| Dry run (`HSQ_DRY_RUN=1`) | No request to GitHub | No request to GitHub |

### Crash consistency (slice 3)

| Transition | Writes in order | Interruption | State on disk | Recovery | Result |
| --- | --- | --- | --- | --- | --- |
| Create or add an App | Key file, then the login record | After GitHub made the App, before the key file has its name | A temporary file with the key, or nothing. The code from GitHub works once, and the state is gone | The user makes a new key on GitHub and uses the form for an existing App, or deletes the App. The next start removes temporary files older than one hour | No login until then |
| | | After the key file, before the record | A key with no record | Each read of the settings lists the key as "not finished", with Finish and Delete. Finish asks GitHub for the App's name and writes the record | One login |
| Get a token | `hosts.yml` with its expiry time, one file replaced with a rename | Before the rename | The earlier token and a temporary file | The next call gets a new token. The next start removes temporary files older than one hour, so it never removes one that another process still writes | A valid token |
| Remove an App login | Login record, key file with its temporary files, then a refused token in each token folder | After the record | A key with no record | The settings list it as "not finished", with Delete | Folders with no secret |
| | | After the key file | A token folder with no record | The next start puts a refused token in it, under the lock of the home. It removes no folder, because a session of another cockpit, or an agent that outlived its cockpit, can use it | Folders with no secret |

The clean-up at start removes nothing when it cannot read the store: each App then looks deleted. Only a store file that
does not exist is an empty store.

Squawk refuses to remove a login that a project uses. It removes App logins only. Finish and Delete can run again with the same result. No
step needs a live session.
