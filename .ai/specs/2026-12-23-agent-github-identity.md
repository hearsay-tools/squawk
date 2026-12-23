# GitHub identity for agents
Status: draft

Combines three explorations of 2026-12-23: review threads (task `bafb0539`), the plugin marketplace
(task `de777d96`) and git identities (task `5988e796`). Written in task `6d6f99bd`. Builds on
[ADR 0011](../../docs/adr/0011-separate-account-storage-and-bindings.md),
[ADR 0055](../../docs/adr/0055-grant-remote-settings-administration-from-the-host.md) and
[ADR 0074](../../docs/adr/0074-put-the-git-forge-behind-the-plugin-api.md).

## Goal

GitHub shows the same account for the operator and for every agent. A reader, a rule or a script
cannot tell who wrote a reply, resolved a thread or pushed a commit.

A project can name a GitHub identity for its agents. Sessions, autosave and Draft PR then act as
that identity. The operator keeps the host login. A project that names no identity works as today.

Squawk has two actors:

| Actor | Acts when | GitHub login |
| --- | --- | --- |
| **Agents** | A session runs `git` or `gh`; Squawk saves or publishes a task's work | The project's agent identity, or the host login when none is set |
| **Cockpit** | The operator clicks; the cockpit reads lists, checks or a plugin search | The host login. A separate identity is [later work](#later-work) |

## Out of scope

- **A security boundary.** Agents run as the same OS user as Squawk and can read its files. This
  feature separates names on GitHub. It does not stop an agent that looks for the host login.
- **Rules about who may resolve a review thread.** GitHub let the test App resolve the owner's thread.
  The rule stays in this repository's scripts. It is a separate issue that needs slice 3.
- **Forges other than GitHub.** The forge definition gets the optional member; only GitHub fills it.
- **SSH remotes with a host alias** (`git@github-work:`). Setting an identity on such a project is refused.

## Done when

- **Outcome:** in a project with an agent identity, commits, pushes, pull requests, comments and
  resolved threads from a task show that identity on GitHub. Merges from a card show the operator.
- **Proof:** a task in a test repository opens a pull request as the App, and its token is replaced
  while the session runs. An e2e test with a fake `gh` shows the environment of a session, of an
  autosave and of Draft PR.
- **Failure:** when GitHub answers with another login than the identity's, the task does not start.
  The error names both logins. Squawk never uses the host login in its place.

## Evidence

Live test on 2026-12-23 with the GitHub App `squawk-agent`, in
[hearsay-tools/cezar-queue-lab-7163ffa5#3](https://github.com/hearsay-tools/cezar-queue-lab-7163ffa5/pull/3),
with `gh` 2.100.0. The session environment held a private `GH_CONFIG_DIR` and an empty `GH_TOKEN`.

| Check | Result |
| --- | --- |
| Push, open a pull request, comment, reply in a thread | Shown as `squawk-agent[bot]` |
| Resolve a thread that the owner opened | Allowed; `resolvedBy` is `squawk-agent[bot]` |
| Approve its own pull request | Refused by GitHub |
| Push a workflow file | Allowed with the Workflows permission |
| Replace the token in the folder, revoke the old one, push again | Works; `gh` and `git` read the folder on each call |
| `gh api graphql -f query='{viewer{login}}'` | `squawk-agent[bot]` |
| `gh api user` | HTTP 403 for an App |
| The same folder through a proxy that adds credentials | GitHub sees `wjarka`, without an error |

Three results shape the design:

1. **A proxy can replace the identity without an error.** Agent Vault swaps the token of each GitHub
   request. When the GitHub hosts are in `NO_PROXY`, the App's own token arrives.
2. **A host Git setting can block the login.** With `credential.https://github.com.username` in the
   global Git config, `gh auth git-credential` returned no password for the bot. The session must
   set that key too.
3. **`GIT_AUTHOR_NAME` is the wrong tool for the commit author.** It overrides `git -c user.name`, so
   it breaks tests that make commits. An `includeIf.gitdir:<git dir>.path` entry in `GIT_CONFIG_*` set
   the author in the checkout and its worktrees. It did not change a nested repository or `git -c`.

Current code (`0554cde5c`, paths under `packages/cezar/src/`):

- `core/agent-env.ts` passes `GH_TOKEN`, `GITHUB_TOKEN`, `GH_CONFIG_DIR` and the proxy variables to every session.
- `workflows/run/launch-context.ts` (`launchParts`) is the one place that both launch sites use.
- `core/launch-registry.ts` skips a launch part that throws. An identity cannot be a launch part,
  because a failure would start the session with the host login.
- `server/draft-pr.ts` pushes, and `features/github/github-create-pr.ts` starts `gh`, with the environment of the server.
- `core/secret-redaction.ts` does not match the new App token (`ghs_<app id>_<JWT>`, 390 characters in the test).

Repository effects, from `hearsay-tools/squawk`:

- CodeRabbit skips pull requests from bots: "Bot user detected" on all 12 newest pull requests by `cezarion-release`.
- `.github/scripts/friction-policy.cjs` selects issues by `wjarka` only.
- `.github/workflows/issue-intake.yml` fails for a bot other than `claude[bot]`.

## Decisions

| # | Decision | Reason |
| --- | --- | --- |
| 1 | The agent identity covers everything a session does on GitHub (owner, 2026-12-23) | A session has one login. A split by action needs a special command, and a plain `gh` call would still use the host login |
| 2 | An identity is a `gh` config folder, and nothing else | `gh` and `git` read it on each call, so a token can change while a session runs. It works for an App, a second user account and a token. ADR 0011 uses the same idea for agent accounts |
| 3 | Agents get an identity per project. There is no host default | An App works only where it is installed. A default would break each project without it |
| 4 | Squawk asks GitHub who the session is before it starts | This is the only check that finds a proxy that replaces the token |
| 5 | A set identity that fails stops the launch. An unset one uses the host login | A silent return to the host login is the error that this feature removes |
| 6 | GitHub App support is an external plugin that keeps a folder fresh | It needs setup, so `VISION.md` principle 1 puts it outside the package. It needs no new plugin API |

## Plan

### Slice 1: the agent identity (core and the GitHub feature)

**Store.** `<config>/github-identities.json`, mode 0600, through `HomeStore`:

```json
{
  "version": 1,
  "identities": [{ "id": "squawk-agent", "configDir": "~/.config/squawk/gh/squawk-agent" }],
  "agents": { "/repos/squawk": "squawk-agent" }
}
```

It holds paths, never a token. Reads and writes follow `workspace/agent-accounts.ts`, except for one
rule: a file that is corrupt, or a project that names a missing identity, is an error for that project.
It does not mean "no identity".

**Forge member.** `ForgeDefinition` gets an optional `session` member with two methods. The GitHub feature implements it:

- `environment(configDir, gitDir, route)` returns the variables in the table below.
- `whoAmI(environment)` returns the login and the numeric id.

| Variable | Value |
| --- | --- |
| `GH_CONFIG_DIR` | The identity's folder |
| `GH_TOKEN`, `GITHUB_TOKEN` | Empty, which `gh` reads as not set |
| `GIT_CONFIG_*`, added after any that the host sets | An empty `credential.helper`, then `!gh auth git-credential`; `credential.https://github.com.username`; HTTPS in place of `git@github.com:`; the `includeIf` entries for the author, with commit signing off |
| `NO_PROXY`, `no_proxy` | The host value plus the GitHub hosts, only for the `direct` route |

The commit author is `<login> <id+login@users.noreply.github.com>`, from `whoAmI`. The operator does not type it.

**Check and route.** Before the first launch with an identity, Squawk calls `whoAmI` through the host's
normal network settings. If GitHub answers with another login than the folder names, Squawk tries
again with the GitHub hosts in `NO_PROXY`. It keeps the route that gives the right login. The
result stays in memory for one hour for each identity.

**Callers.** `launchParts` resolves the identity before `resolveLaunchParts` and adds its variables
last. Autosave gets the author only, so a network or token failure never blocks a save. Draft PR and
the task's Commit and Push buttons get the full environment. The merge card, the merge button, forge
reads, waits, automations and unattended auto-merge keep the host login.

**Settings.** Project settings get one field, "Agents use this GitHub login", with the host login as the
default. Adding an identity takes a folder path and shows the login that GitHub returns. Writes need
`settingsAdmin`. The task page shows the login when it is not the host login.

**Redaction.** `core/secret-redaction.ts` matches the new App token. This change is independent and can merge first.

### Slice 2: the GitHub App plugin

`@hearsay-tools/squawk-plugin-github-app`, in its own repository, as the webhooks plugin is.

- `hsq github-app setup` prints a prefilled App form link, reads the App ID and the key path, and
  checks the installation. It writes the folder and adds the identity.
- A server hook replaces the token 10 minutes before it expires. It writes `hosts.yml` with a rename,
  in the format that `gh` itself writes, so that `gh` does not rewrite the file.
- The App asks for no organization permission. A repository admin can then install it, unless the
  organization blocks that. A private App works only in the account that owns it, so each
  organization has its own App.

### Slice 3: use it in `hearsay-tools/squawk`

The operator installs the App on the repository. Before the project setting changes:

1. `friction-policy.cjs` and `issue-intake.yml` accept `squawk-agent[bot]`.
2. One pull request from the App shows which review apps react. CodeRabbit skips it, so
   `review-router.yml` requests the review with its existing user token.
3. Agents that write to other repositories, such as `apptension/toolkit-dev`, need the App there too. Without it, those writes fail.
4. Agents stop moving project board cards. The App has no organization permission, and `pr-readiness` moves them.

### Later work

- **Cockpit identity.** For an operator whose host login is not the one they want for clicks. It needs
  an identity in the forge clients, and a cache key and a rate-limit pause for each identity. Unattended
  auto-merge moves to the agent identity in the same slice.
- **Operator check.** `server/card-routes.ts` treats each local caller as the operator, so an agent can
  submit a merge card. Marketplace installs from the cockpit need the same check. It gets its own spec,
  and it must ship before the Cockpit identity.

## Case tables

No run state, lock or multi-write transition changes. The store has one write for each change.

### Launch cases

| Case | Behavior |
| --- | --- |
| No identity set for the project | Host login, and no request to GitHub |
| GitHub returns the identity's login | The session starts with the identity |
| GitHub returns another login on both routes | The launch fails and names both logins |
| Token refused (HTTP 401), folder missing or store corrupt | The launch fails and names the identity and the folder |
| GitHub unreachable, rate limited or HTTP 5xx | The session starts with the identity, the `direct` route and a warning in the transcript. No proxy can replace the token on that route, so a GitHub call works as the identity or fails |
| `gh` not installed | The session starts with a warning, as today without `gh` |
| Continue, a new step or a worker | Resolved again, so a changed setting applies at the next launch |
| Setting changed while a session runs | The session keeps its login until it ends |
| Token replaced while a session runs | The next `gh` or `git` call uses the new token |
| Plugin stopped, token expired in a session | `gh` fails with HTTP 401. The session does not get the host login |
| Remote host | Each host reads its own store (ADR 0077) |
| Dry run (`HSQ_DRY_RUN=1`) | No check and no request to GitHub |
