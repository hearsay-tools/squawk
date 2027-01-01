# Install plugins from the cockpit and find them without a Squawk service

> **Status:** Accepted (product decisions 2026-12-24; delivered by epic hearsay-tools/squawk#5836).

Design spec: [plugin marketplace](../../.ai/specs/2026-12-25-plugin-marketplace.md) (spec issue hearsay-tools/squawk#5837). Amends `VISION.md`, [ADR 0055](0055-grant-remote-settings-administration-from-the-host.md), [ADR 0070](0070-load-host-folder-plugins-and-export-the-runner-kit.md) section 1 and [ADR 0087](0087-installable-plugins.md) sections 2 and 4.

## Context

[ADR 0087](0087-installable-plugins.md) made plugins installable with a trust step, but only from the host's command line. It refused every cockpit and HTTP change. An operator must find a package name outside Squawk, decide alone who made the package, and open a terminal. A user who drives Squawk from a phone cannot do that.

A cockpit that may edit agent config or worktree setup can already store commands that the host runs. An install gives no larger right.

## Decision

### 1. `settingsAdmin` allows plugin changes

A cockpit with `settingsAdmin` can review, install, update and remove plugins: a local cockpit, or a hosted one on loopback after `hsq remote-settings enable`. Every other hosted cockpit can browse and copy the CLI command. Its change requests get HTTP 409. An operator who enabled remote settings before this decision grants plugin changes too, after the upgrade.

### 2. Loopback HTTP has the trust of the OS user

A process of the same OS user, such as a task agent, can call the local cockpit without an `Origin` header. It can already write `<config>/plugins/`, which loads with no trust record, and it can already change agent config over HTTP. Squawk therefore adds no secret for plugin routes. The Host and Origin checks of ADR 0046 still stop other web pages.

`hsq plugins install`, `update` and `remove` still refuse in a Squawk task. That stops an agent's mistake. It is not a security boundary.

### 3. Review first, then an install bound to the digest

`hsq plugins inspect` fetches and checks a package without a change to the Squawk home. The cockpit shows the result. The install fetches the package again and compares its SHA-256 tree digest with the reviewed one. A difference changes nothing. No state waits on disk between the two requests.

The server runs each step in a cold child `hsq plugins` process. The installer's synchronous work never blocks the server, and the cockpit and the CLI share one lock and one set of checks.

### 4. Discovery uses the public registries

Squawk searches npm for the keyword `squawk-plugin` and GitHub for the topic `squawk-plugin`, from the user's host and only when the page is open. It has its own request limits and its own cache in `<cache>`. It uses no GitHub login. There is no Squawk service, rating or review.

### 5. Only the source decides who made a plugin

**Official** is an npm package in `@hearsay-tools/` or a repository of the GitHub owner `hearsay-tools` that is not a fork. In the review, npm's public registry or GitHub must confirm it. For GitHub, the reviewed commit must also be the head of the default branch, or of the branch or tag that the source names. Anyone can open a pull request, and git fetches it from the official repository as `refs/pull/<n>/head`, so the owner alone proves nothing. A source that names such a ref or a bare commit is Third-party. Every other package from npm or GitHub is **Third-party**. An author, a description or a repository link in a package is text, not proof. An npm package and a repository show as one entry only when each names the other.

### 6. Limits that stay

- The general gateway still refuses plugin routes and nested package management. The main server can
  ask a directly connected server for installed packages, marketplace listings, the current operation
  or a new operation (hearsay-tools/squawk#6343). It forwards no plugin code or plugin-defined routes.
  These four handlers require main `settingsAdmin`. Only the first two work without the target grant.
  Each server checks its own grant. An operation is bound to the selected connection and server process.
  A target change expires the confirmation. An uncertain reply never triggers a second submission.
- A package change belongs to one Squawk home, not a project or a private server copy. Servers that
  share the home share installed packages. The cockpit neither restarts them nor loads a change live.
- `/api/v1/home/recovery/*` refuses `plugins.json`.
- The cockpit installs from npm and `https://github.com/` only. The CLI keeps all sources.
- A running `hsq serve` loads a change after a restart. New `hsq` commands load it at once. The cockpit says both.
- Project-scoped plugins stay out of scope.

## Changes to earlier decisions

| Document and section | Previous rule | Change |
| --- | --- | --- |
| `VISION.md` principle 4 | A remote cockpit session never installs or toggles plugins | It can when the host operator granted `settingsAdmin` |
| `VISION.md` Out of scope | No plugin installation from the cockpit, and no screen code from a remote session | Allowed with `settingsAdmin`. Project-scoped plugins stay out |
| ADR 0055 | The list of what `settingsAdmin` gates | Adds plugin review, install, update and remove |
| ADR 0070 section 1 | No cockpit UI and no HTTP route changes a plugin | Sections 1 and 2 above |
| ADR 0087 section 2 | The trust step prevents every cockpit and HTTP change | It prevents a change without `settingsAdmin` or without a matching digest, and still the restore of `plugins.json` |
| ADR 0087 section 4 | No cockpit UI and no HTTP route manages plugins, also with `hsq remote-settings enable` | Sections 1 and 6 above |

## Consequences

- A user installs a plugin from a phone, with the same checks as on the command line.
- On a hosted cockpit with the grant, each admitted user can run code on the host. This was true before, and the page warns about it.
- A new version between review and install needs a second review.
- An installed plugin is not active in the cockpit until someone restarts `hsq serve` on the host.
- An author who publishes only source files gets a listing without an install button.
- Discovery depends on two public services. When they fail, the page shows the saved list, and installed plugins work.

## Considered options

- **Cockpit installs on a local cockpit only.** Rejected by the owner. A VPS operator already grants equal rights with `hsq remote-settings enable`.
- **A separate grant for plugins.** Rejected. It protects nothing that `settingsAdmin` leaves closed.
- **A secret for the operator that agents cannot read.** Rejected by the owner. Agents run as the same OS user and can write the plugin folder.
- **Keep the staged package between review and install.** Rejected. Any other plugin command deletes it, and a closed browser leaves it on disk.
- **Install the exact reviewed version.** Rejected. The recorded source would never update.
- **Run the installer in the server process.** Rejected. Its archive and digest work blocks every live stream.
- **Use the shared GitHub request gate or the user's login for the search.** Rejected. One search limit would pause pull request waits and automations.
- **A curated list in this repository.** Rejected. Each new plugin would need a Squawk release or a file that Squawk hosts.
