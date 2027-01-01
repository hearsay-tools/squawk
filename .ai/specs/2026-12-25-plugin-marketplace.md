# Plugin marketplace and cockpit installation
Status: done

Spec and plan for epic hearsay-tools/squawk#5836, written under hearsay-tools/squawk#5837 and recorded in
[ADR 0092](../../docs/adr/0092-install-plugins-from-the-cockpit.md). Builds on
[ADR 0087](../../docs/adr/0087-installable-plugins.md) and the
[installable plugins spec](2026-12-21-installable-plugins.md), which stay the authority on staging, trust
records, digests, leases and crash safety.

## Goal

An operator finds a plugin, sees who made it, reviews it and installs it in the cockpit at
`/settings/global/plugins`. Today this needs a package name from outside Squawk and a command on the host.

## Out of scope

- **GitHub Release `.tgz` files over HTTPS.** Follow-up after this epic.
- **A button that restarts `hsq serve`.** It waits for a supervised restart protocol.
- **Plugins on remote hosts through `/h/<hostId>/`.** Each host manages its own plugins ([ADR 0077](../../docs/adr/0077-run-remote-tasks-on-full-squawk-servers-behind-a-gateway.md)).
- **A Squawk marketplace service, ratings or reviews.** `VISION.md` allows no backend.
- **Restore of `plugins.json` over HTTP.** `home-recovery-routes.ts` keeps its 403.
- **Local folders, `.tgz` files, SSH URLs and other git hosts in the cockpit.** The CLI installs them. The
  cockpit shows the command.
- **New display fields in `package.json`** (`displayName`, `category`, `gitRef`). See decision 8.
- **Update checks in the background.** Squawk looks for a new version only when the page is open.

## Done when

- **Outcome:** the page finds npm packages with the keyword `squawk-plugin` and GitHub repositories with the topic
  `squawk-plugin`. A local cockpit, or a hosted one with `settingsAdmin`, installs, updates and removes a
  plugin. Another hosted cockpit shows the same list and the exact CLI command.
- **Proof:** an e2e test installs, updates and removes a plugin from a fixture registry in a real browser, and a live
  run installs `@hearsay-tools/squawk-plugin-webhooks`. Each command under [structural checks](#structural-checks) exits 0
  on main.
- **Failure:** a package whose files changed after the review is refused with `digest-mismatch`, and
  `plugins.json` stays as it was. A change request without `settingsAdmin` gets HTTP 409.

## Evidence

The state before the work: code at `f5c820f16`. Paths are under `packages/cezar/src/` unless noted. Live checks on 2026-12-25.

- **One plugin exists.** The npm search returns `@hearsay-tools/squawk-plugin-webhooks` 1.0.2. The GitHub topic search
  returns 0, because that repository has no topics.
- **Search responses carry no `ETag`.** Neither the npm nor the GitHub search sends one, so a conditional
  request cannot save a search. The epic assumed that it could. `raw.githubusercontent.com` sends an `ETag`
  and does not count against the API limit.
- **The npm search result has no `engines`.** Compatibility needs one more read of `/<name>/<version>` for each package.
- **An install that names an exact version never updates.** `requestForSource()` (`plugin/sources.ts`) fetches the
  recorded `spec` or `ref` again. A cockpit install with `name@1.0.2` would stay at 1.0.2 for ever.
- **`cleanOrphanStages()`** (`plugin/installer.ts`) deletes every `.stage-*` folder when a mutating command starts, so no
  stage can wait for an answer from the browser.
- **Staging blocks its thread:** `gunzipSync`, `copyFileSync` and the tree digest are synchronous.
- **The CLI loads a new plugin at once.** Each runtime `hsq` command boots the plugins again. `hsq serve` seals its registries
  at boot, so it needs a restart.
- **`githubRequestGate`** (`core/github-request-gate.ts`) pauses every GitHub request of the process for 1 to 15 minutes after one
  rate-limit reply.
- **The gateway forwards every `/api/v1/*` path** except cockpit screens and components (`features/hosts/gateway.ts`). A
  remote server behind an SSH tunnel can report `settingsAdmin: true`, so without a refusal the main cockpit could
  change its plugins.
- **npm registries can differ.** `npm pack` follows the host's `.npmrc`. A private registry can serve another
  `@hearsay-tools/*` package than registry.npmjs.org.
- **Work in flight.** hearsay-tools/squawk#5842 changes `plugin/{cli,installer}.ts` and adds `squawkInvocation()`.
  hearsay-tools/squawk#5833 changes `plugin/cli.ts`. They hold ADR 0091 and 0090.

## Decisions

Owner decisions of 2026-12-24 (epic hearsay-tools/squawk#5836):

| # | Decision |
| --- | --- |
| 1 | `settingsAdmin` allows plugin changes in the cockpit: a local cockpit, or a hosted one after `hsq remote-settings enable` |
| 2 | Loopback HTTP has the trust of the OS user, as for agent config and worktree setup. The CLI keeps its `HSQ_TASK_ID` refusal, and [ADR 0046](../../docs/adr/0046-guard-local-http-and-websocket-authority.md) Host and Origin checks stay |
| 3 | The cockpit installs npm packages and prebuilt GitHub repositories |

Decisions of this spec, approved by the owner on 2026-12-25:

| # | Decision | Reason |
| --- | --- | --- |
| 4 | The tree digest is the only pin. The cockpit sends the source as the user chose it (`name`, not `name@1.0.2`) with the reviewed digest | The digest covers every file. An exact version in the source would stop later updates |
| 5 | The HTTP API accepts an npm spec or `https://github.com/<owner>/<repo>[#ref]` only | A browser request must not read host folders or reach other hosts. The CLI takes the other forms |
| 6 | GitHub discovery is anonymous: no `gh`, no token | It cannot use up the user's search limit, and it needs no login choice. Ten searches a minute are enough with the cache. Private repositories do not show; their owner uses the CLI |
| 7 | "Official" in the review needs proof from the public source, not only the name | A private registry or a fork could otherwise carry the badge. See [Provenance](#provenance) |
| 8 | No new `package.json` fields. The page shows the package name as the title | A free display name lets a package look official. No screen needs a category. An author who cannot publish to npm commits the built files to the default branch |
| 9 | One operation at a time for each server, polled by the page | The installer has one lock already. A phone that disconnects finds the result again |
| 10 | The server does not ask for an `acknowledged` field. The third-party checkbox is in the page | The server cannot check a person. A request with the right digest already proves that a review ran |
| 11 | An existing `hsq remote-settings enable` also allows plugin changes after the upgrade | The grant already allows commands that the host runs. The page, the command and the changelog say it |

## Design

### Layers

`feature:plugin-marketplace` in `lint/layers.json` holds `plugin-marketplace/` and `server/plugin-marketplace-routes.ts`,
as `feature:runner-install` does. The server mounts it; it is not an external plugin, so a broken plugin never
removes the page that repairs it.

| Part | Holds |
| --- | --- |
| `plugin/` (core) | `inspect`, `--expect-digest`, JSON errors |
| `plugin-marketplace/discovery/` | npm and GitHub readers, limiter, cache, merge, provenance |
| `plugin-marketplace/manage/` | child process, operation state, installed-state merge |
| `packages/contract/src/plugin-marketplace.ts`, `plugin-management.ts` | HTTP schemas |
| `packages/web/src/routes/settings/plugins/` | the page |

### CLI: inspect and expect-digest

```
hsq plugins inspect <source> [--name <id>] [--json]
hsq plugins inspect --update <id> [--json]
hsq plugins install <source> [--yes] [--name <id>] [--expect-digest <sha256:64hex>] [--json]
hsq plugins update <id> [--yes] [--expect-digest <sha256:64hex>] [--json]
```

**`inspect`** fetches the source, runs every check that `install` runs (tree, manifest, `engines.squawk`,
dependencies, id collisions) and prints the result. It stages in a private `mkdtemp` folder under the system
temporary folder and removes it. `cleanOrphanStages()` cannot touch it. Ordinary inspection takes no
plugin lock and writes nothing under the Squawk home, so a slow fetch blocks no other command. It runs
cold and no plugin code runs. Ordinary inspection works in a Squawk task because it changes nothing.

For a cockpit update review the child receives `inspect --update <id> --expect-entry <revision>`.
This bound inspection takes the plugin writer lock, checks the installed entry before and after the
fetch, and releases the lock before the user confirms. Other writers can be busy during this fetch.

```json
{
  "id": "squawk-plugin-webhooks",
  "packageName": "@hearsay-tools/squawk-plugin-webhooks",
  "version": "1.0.2",
  "squawkEngine": ">=0.19.0 <0.21.0",
  "entry": "dist/index.js",
  "source": { "kind": "npm", "spec": "@hearsay-tools/squawk-plugin-webhooks", "resolvedName": "@hearsay-tools/squawk-plugin-webhooks", "integrity": "sha512-…" },
  "digest": "sha256:…",
  "previous": { "version": "1.0.1", "digest": "sha256:…" },
  "unchanged": false
}
```

`previous` and `unchanged` come only with `--update`. `unchanged` follows the rule of `update`: same digest, trusted
and intact on disk.

**`--expect-digest`** compares the digest of the staged tree before the trust question. A difference stops the
command, removes the stage and changes nothing. It does not replace `--yes`. `update --expect-digest` needs an id.
A value that is not `sha256:` and 64 lowercase hex characters is a usage error.

**JSON errors.** With `--json`, a failure prints one object on stdout: `{"error":{"code":"digest-mismatch","message":"…"}}`.
Exit codes stay 1 and 2. For `update <id>`, the failed result carries the same `code`. Codes:

`usage`, `task-context`, `legacy-home`, `source-invalid`, `fetch-failed`, `package-refused`, `engine-mismatch`,
`id-required`, `id-taken`, `not-installed`, `digest-mismatch`, `trust-required`, `declined`, `locked`, `manifest-invalid`, `release-in-use`, `failed`.

### Discovery

Nothing runs at boot. The first request to the marketplace route opens the cache and starts the readers.

| | npm | GitHub |
| --- | --- | --- |
| Search | `https://registry.npmjs.org/-/v1/search?text=keywords:squawk-plugin <q>&size=100` | `https://api.github.com/search/repositories?q=topic:squawk-plugin <q>&per_page=100` |
| Kept only when | `keywords` holds `squawk-plugin`, and the name, description or keywords hold each word of `q`: npm only ranks by these words | `topics` holds `squawk-plugin`, not archived |
| Detail | `/<name>/<version>`: `engines`, `deprecated`, `repository`, `dist.integrity` | `raw.githubusercontent.com/<full_name>/<default_branch>/package.json`, then `HEAD` of the entry file |
| Detail cached by | `name@version`, 24 hours | `full_name@default_branch@pushed_at`, 24 hours, with its `ETag` |

`q` has at most 100 characters. Characters other than letters, digits, space, `@`, `/`, `.`, `_` and `-` become spaces, so a query cannot
add a search qualifier. The page sends it after 300 ms without typing.

**Limits.** Each source has its own limiter in this feature: 4 requests at a time, 5 seconds for each request, 1 MiB for a
search reply and 256 KiB for a manifest. A 429, or a 403 with a rate-limit header or text, pauses that source until
`retry-after` or `x-ratelimit-reset`, or for 60 seconds. The status and the headers start the pause
before Squawk reads the body, so a body that is too large, late or cut off changes nothing. The feature never imports `core/github-request-gate.ts`.

**Classification of a GitHub repository:**

| Finding | Shown as | Install |
| --- | --- | --- |
| Paired with an npm package (below) | One npm entry with a GitHub link and stars | npm |
| Valid manifest and the entry file exists | Prebuilt | `https://github.com/<full_name>` |
| Manifest without the entry file, or a `.ts` entry | Source only | No |
| No `package.json`, or an invalid one | Source only | No |
| The detail read failed | Not checked | Review stays available: `inspect` decides |

**Compatible** means that `satisfiesRange()` accepts the running version. An entry without a valid `engines.squawk` is
not compatible. The page says why.

**Pairing** needs both directions: the npm manifest's `repository` names the GitHub repository, and the `package.json` in that
repository has the name of the npm package. An unproved claim gives no link and no stars.
For a query, each match also finds its pair in the saved list without a query, with no new request, and a proved pair always shows as its npm entry.

**Install commands.** The CLI accepts each listed command without a change. A package whose name the
HTTP API refuses as a [source](#http-routes) is not listed: npm or the CLI reads such a name as a file, a folder or an option. When `defaultPluginId()` gives no id for the package name, the
command has a valid `--name <id>`. An entry has no command when it is source only, or when its details are known and
it is not compatible, because the installer refuses it. An entry that is not checked keeps its command.

**Text from authors** is plain text: control and bidirectional characters removed, at most 300 characters for a
description. Squawk builds every link itself from the npm name or the GitHub full name. It never shows an
author's URL, HTML or Markdown.

### Provenance

| Tier | In the list | In the review |
| --- | --- | --- |
| **Bundled** | Loaded from the Squawk package | No review |
| **Official** | npm name in `@hearsay-tools/`, or a GitHub repository with owner `hearsay-tools` and `fork: false` | npm: the `integrity` of the inspected package is the one that registry.npmjs.org gives for that version. GitHub: the API says the repository belongs to `hearsay-tools` and is not a fork, and it gives the inspected commit for the ref of the source (below) |
| **Third-party** | Every other npm package or repository | Also every package whose official proof failed or could not run. The review then says so |
| **Local** | Installed from a folder or `.tgz`, a manual folder in `<config>/plugins/`, or a git host other than GitHub | No review in the cockpit |

Only the npm name, the GitHub API and the recorded source decide. `author`, `publisher`, `repository` and the description
never do. An installed entry gets its tier
from its recorded source, without a network call. This tier repeats the name rule and is not a new proof: the proof ran in the review.

**The ref of a GitHub source.** Anyone can open a pull request, and git fetches it from the official repository. GitHub also
serves a commit of any fork by its SHA. So the review asks `/repos/<full_name>/commits/<name>` and compares the answer with the
inspected commit:

| `#ref` | Names in the request |
| --- | --- |
| None, or `HEAD` | `HEAD` |
| `main`, `v1.0.0` | `refs/tags/<ref>`, then `refs/heads/<ref>`. One match is enough |
| `heads/<x>`, `refs/heads/<x>`, `tags/<x>`, `refs/tags/<x>` | The full name only |
| Another `refs/…`, `pull/…`, a full commit SHA, or a ref with an empty, `.` or `..` part | None: third-party, in the review and in the installed list |

GitHub finds an annotated tag only by its full name. Each part of the name is encoded.

**No answer.** The proof has 10 seconds after the command ended, apart from the time limit of the command. No connection, a rate limit, a redirect or an unexpected
status leaves the proof unavailable, and the review succeeds as third-party. The proof has its own request limits, so a paused search takes
no badge away.

### Cache

`<cache>/plugin-marketplace.db`, SQLite, mode 0600, opened at the first request:

```sql
CREATE TABLE entries (
  key TEXT PRIMARY KEY, payload TEXT NOT NULL, etag TEXT,
  synced_at INTEGER NOT NULL, accessed_at INTEGER NOT NULL, bytes INTEGER NOT NULL
) STRICT;
```

A search answer has no `ETag`, so only its age decides when Squawk reads it again. The `etag` column serves the
`package.json` of a GitHub repository: after its 24 hours, the read sends `If-None-Match`, and a 304 renews the entry.

A search without a query is fresh for 15 minutes, one with a query for 5 minutes. An older answer is sent at once and refreshed in the
background. Without an answer, the request waits up to 10 seconds and sends what it has. `refresh=1` reads again,
but not during a pause. The cache keeps at most 500 entries and 8 MiB, oldest access out first. No secret is stored.

**A failed read or write.** Squawk deletes the file and builds it again only when the file is damaged (`SQLITE_CORRUPT`,
`SQLITE_NOTADB`, or a schema that SQLite cannot read) or has an unknown schema version. While another server holds the
file, the call gets no saved answer. Every other failure, such as a full disk, a read error or a folder that is not
writable, keeps the file and its answers. Squawk opens the file again once. When that fails too, it goes on with a copy
of the answers in memory until the server stops.

### HTTP routes

All under `/api/v1`, `Cache-Control: no-store`, behind the Host and Origin guard of ADR 0046.

| Route | Gate | Answer |
| --- | --- | --- |
| `GET /plugins/marketplace?q=&refresh=1` | None | `{ entries, sources: { npm, github } }`; each source has `state: ok, stale, rate-limited or offline`, `syncedAt`, `refreshing`, `retryAt` |
| `GET /plugins/installed` | None | `{ plugins, manifestError? }`: bundled, installed and manual plugins with tier, version, source and [state](#installed-state) |
| `POST /plugins/operations` | `settingsAdmin` | 202 with the operation; 409 when one runs |
| `GET /plugins/operations/current` | `settingsAdmin` | The current or last operation, or `null` |

Body of `POST /plugins/operations`, a strict union on `action`:

| `action` | Fields | Child command |
| --- | --- | --- |
| `review-install` | `source`, `name?` | `inspect <source> [--name <id>] --json` |
| `review-update` | `id` | `inspect --update <id> --json` |
| `install` | `source`, `name?`, `expectDigest` | `install <source> [--name <id>] --yes --expect-digest <d> --json` |
| `update` | `id`, `expectDigest` | `update <id> --yes --expect-digest <d> --json` |
| `remove` | `id` | `remove <id> --json` |

The server sends `--name` when the body has `name`. A review and its install use the same `name`, so an id that the user
chose after `id-taken` or `id-required` (the package name gives no valid id) reaches both commands.

**Sources.** The API is stricter than the CLI, because npm reads `foo@..`, `foo@.x` and `foo@x.tgz` as a folder or a file:

- npm: a package name with an optional version, range or tag. No name that starts with `-` or `~`, no version that starts with `.` or `-`, and no
  name or version that ends in `.tgz`, `.tar.gz` or `.tar`, in any letter case.
- GitHub: `https://github.com/<owner>/<repo>`, with an optional `.git` and `#ref`. No credentials, port, query, encoded character, `..` or empty part.

Another source gets 400 before a child starts. `review-update` and `update` name an installed plugin whose recorded source can be another
one: they get 409 with the command `hsq plugins update <id>`. `remove` works for every source. `actions` in the installed list follows the same rule.

A 409 has its own text for a missing grant, a running operation, a server that stops, and an update that needs the command line.

The entries of the marketplace answer carry `installSource`, `installCommand`, `tier`, `format` (`npm`, `prebuilt`, `source-only`, `unchecked`), `compatible`
and the version. Without `settingsAdmin` the two gated routes give 409 and name `hsq remote-settings enable`.

**Host paths and messages.** A hosted cockpit gets no local path: a `folder` or `tarball` source has only its kind.
A git URL that is not
https or ssh to GitHub is `null`, because it can name an internal host or hold a token. A local cockpit shows such a URL as it was
recorded. A hosted cockpit gets a fixed text for each error code, as health does ([ADR 0070](../../docs/adr/0070-load-host-folder-plugins-and-export-the-runner-kit.md) § 5). A
local cockpit also gets the message of the command.

**Remote hosts.** The gateway answers 404 for every `/api/v1/plugins/*` path before it connects, with the
path check that `isCockpitAssetPath()` uses. For a selected remote host the page names the host and shows the
`hsq plugins` command and a link to the matching Hosts row. Remote Settings makes no package request.

**Hosts** (hearsay-tools/squawk#6343). Four dedicated main routes under `/api/v1/hosts/:id/packages`
map GET `installed`, `marketplace`, `operations/current` and POST `operations` to that direct peer.
None accepts a destination URL. No redirects, upgrades, raw headers, private command output or
remote UI cross the boundary. The installed read pins the process and reports the verified listen
port and grant. Every request needs main settings administration. Both operations routes need
target administration too. This server uses the main client and also pins the process.

Hosts requires `expectEntry` for review-update, update and remove. This is the revision of the
selected installed record, not the candidate tree digest. The server checks it before admission.
The child checks it again under the home-wide writer lock before fetching or removing. A review
releases that lock before cockpit confirmation. CLI prompts keep it. The final manifest read,
comparison and write share one HomeStore transaction with respect to backup and recovery writers.
The plugin lock stays held through rollback and pruning. A review never reserves a release.

### Child process

The server starts `squawkInvocation()` with `plugins …` as an argument list, never a shell, through `startOwnedGroup()`
in `detached-process.ts`. The child has the server's environment and home, no stdin, and at most 1 MiB of kept
output. More output does not stop the command, because a change can be in progress. `HSQ_TASK_ID` stays in the environment, so a cockpit that a task started cannot install.

An operation runs until no process of its group runs (on Windows: until the command ended). A timeout sends SIGTERM and, after 5 seconds, SIGKILL. A server stop gives 2 seconds, starts with
the other stops of the server and ends before the server does, inside the 5 seconds that `hsq serve` has for its shutdown.

**Operation states** (memory only):

| State | Leaves by | Next |
| --- | --- | --- |
| `none` (also after a server start) | A valid `POST` | `running` |
| `running` | Exit 0 and output that matches the schema | `succeeded` |
| `running` | Another exit, or output that does not match | `failed` with the code, or `failed` |
| `running` | 3 minutes for a review, 10 minutes for a change | Group stopped, `failed` with `timeout` |
| `running` | Server stops | Group stopped; the state is lost |
| `succeeded`, `failed` | A valid `POST` | `running` |

After an exit other than success of a change, `plugins.json` is the truth: the page reads the installed list again. When the operation id that
the page polls is gone, the page says that Squawk restarted, or that it missed the end because another operation started. For
a change, it points to the Installed tab.

### Installed state

`GET /plugins/installed` lists three sources. The server reads no plugin file and computes no digest.

**Bundled and manual plugins** have no entry in `plugins.json`, so the server never compares them with it. A loaded one is
`active`. A skipped one is `skipped`, with the fixed text for the reason. The cockpit cannot change them. A manual folder
that someone adds or deletes while the server runs shows after a restart.

**Installed plugins** (`source: installed` in the load report, or an entry in `plugins.json`) are compared by release folder:

| Load report | `plugins.json` | State | Text |
| --- | --- | --- | --- |
| Loaded | Same release | `active` | — |
| Absent | Present | `pending-install` | Loads in this cockpit after a restart |
| Loaded or skipped | Other release | `pending-update` | This cockpit uses the new version after a restart |
| Loaded | Absent | `pending-remove` | Removed. This cockpit still runs it until a restart |
| Skipped | Same release, trusted before the server loaded its plugins | `skipped` | The fixed text for the reason |
| Skipped | Same release, trusted later: an update repaired its files | `pending-update` | This cockpit uses the new version after a restart |
| Skipped | Absent | Not listed | — |
| Any | Invalid file | `manifestError` | Shown above the list; no change is possible |

With an invalid file, the list holds the bundled, manual and loaded plugins, without actions. An installed plugin that the file does not name
has no tier and no source: `tier` and `source` are `null`.

### The page

`/settings/global/plugins` has the tabs **Installed** and **Marketplace**, linked from Workspace tools and the
skipped-plugins banner. The id of each core settings section, `plugins` included, is reserved, so a settings
section of a plugin cannot take its address. The page uses existing parts of the cockpit:

| Element | Existing part |
| --- | --- |
| Tabs | `ui/tabs` |
| Tier and compatibility | `ui/badge`; words, not color only |
| Filters: All, Official, Third-party; Compatible only | `facet-filter`, `ui/switch` |
| Loading | `ui/skeleton` rows |
| Review | `ui/dialog`; `ui/sheet` on a phone |
| Remove | `ui/alert-dialog` |
| Warning on a hosted cockpit | `RemoteSettingsNotice` |

| State | The page shows |
| --- | --- |
| First load | Skeleton rows |
| No result | "No plugins match" and a button that clears the search and the filters. "No plugins found" without a search or a filter |
| One source offline or limited | The other source's results, and one line with the time of the next try |
| Both sources offline | Saved results with their time, or an explanation and Retry |
| Source only | No install button; "This repository has no built files" |
| Not compatible | No install button; the range and the running version |
| Not checked | The install button and the command; a line says that the supported Squawk versions are unknown |
| Installed already | "Installed", and no install button |
| No `settingsAdmin` | The install command with a Copy button, and how the host operator enables installs |
| Direct source | One field for an npm name or a GitHub URL; another form shows the CLI command |
| Operation of another tab | The buttons are off, and the running operation is named |

**Review dialog:** tier, package, version, source with commit or integrity, digest, `engines.squawk`, and
the trust warning of the CLI. For a third-party package the install button stays off until the user checks
"I trust the author of this plugin". `digest-mismatch` says "The package changed after your review" and offers a new
review. A taken id shows a field for another id.

**After a change** the page and a notice say: "New `hsq` commands use this change now. This cockpit uses it after you
restart `hsq serve`." There is no restart button.

Every control has a 44 × 44 px touch target and a visible focus. Text meets AA contrast in light and dark. A
running operation is announced in a live region.

## Structural checks

Each criterion that says "zero", "never" or "every" has a check. S2 made the first two and extended the
gateway test, and S4 made the third. Paths are under `packages/cezar/src/`.

Run each check on main at every phase exit, and save the command, the SHA and the output with the phase evidence. Exit
code 0 means a current pass:

```sh
squeal status --wait 60000 packages/cezar/src/plugin-marketplace/no-boot-network.test.ts
squeal status --wait 60000 packages/cezar/src/plugin-marketplace/boundaries.test.ts
squeal status --wait 60000 packages/cezar/src/server/plugin-marketplace-routes.test.ts   # from Phase 2
squeal status --wait 60000 packages/cezar/src/features/hosts/gateway.test.ts
```

CI runs the same files in `npm test`. No check has a known gap now. A gap found later goes into the last column, with the slice
that closes it.

| Criterion | Check | Known gaps |
| --- | --- | --- |
| Zero network calls at boot | `plugin-marketplace/no-boot-network.test.ts`: boots the server with a network guard, then makes one request and sees the calls | None |
| Marketplace limits never pause `githubRequestGate`; installs never block the event loop | `plugin-marketplace/boundaries.test.ts`: reads the import graph of the feature and fails on `core/github-request-gate.ts`, `plugin/installer.ts`, `plugin/sources.ts` and `pluginTreeDigest`; a 429 from the fixture leaves the gate open | None |
| Every mutation gives 409 without `settingsAdmin` | `server/plugin-marketplace-routes.test.ts`: lists the routes of the router, so a new non-GET route without the gate fails, and so does a router without a mutation | None |
| No `/plugins/*` path passes the gateway | `features/hosts/gateway.test.ts`: plain, encoded and `..` paths | None |

## Case tables

**Process exits** (child of a change):

| Case | What stops it | Behavior |
| --- | --- | --- |
| Normal end | Itself | Result read once |
| Timeout | `stopGroup`, with git and npm in the group | `failed: timeout`; the next command removes the stage |
| `hsq serve` gets SIGINT or SIGTERM | Shutdown stops the group | Before the commit: nothing changed. After it: the new entry is active after the restart |
| `hsq serve` gets SIGKILL | Nothing | The child finishes; `plugins.json` holds its result, and the next start shows it |
| Child gets SIGKILL | — | The crash rules of the [installable plugins spec](2026-12-21-installable-plugins.md); its dead lock is taken over |
| Start identity unreadable on Linux or macOS | `requireStart` refuses the start | `failed`; nothing changed |
| Windows, which has no start identity | The handle of the child proves the process | The command runs. A timeout and a server stop end its process tree. Known limit: a process that the command leaves behind when it ends by itself continues, because its tree has no leader then |

**Locks:** the server takes no lock. The child takes the locks of the installer in their documented order. A CLI
command at the same time waits 30 seconds, then gives `locked`. Two servers with one home are serialized the same way.

**Change between review and install:**

| Change | Result |
| --- | --- |
| npm published a new version, or the branch moved | `digest-mismatch`; review again |
| The CLI installed the same id | `id-taken` |
| The CLI removed the plugin before an update | `not-installed` |
| Squawk was upgraded on disk while the old server runs | The child is the new version and checks `engines.squawk` against itself |

## Plan

Six slices in three phases. Slices of one phase share no file. Each leaves main usable.

| Phase | Slice | Files | Needs |
| --- | --- | --- | --- |
| 1 | **S1. `inspect` and `--expect-digest`** | `plugin/{installer,cli,inspection}.ts` and tests, `built-in-cli-commands.ts`, `docs/plugins.md` | hearsay-tools/squawk#5842 merged |
| 1 | **S2. Discovery and the browse route** | `plugin-marketplace/discovery/`, `server/plugin-marketplace-routes.ts`, the mount in `server/server.ts`, `lint/layers.json` and its test, `features/hosts/gateway.ts`, contract and API client for the marketplace, the two structural tests | — |
| 2 | **S3. Marketplace tab, browse only** | `packages/web/src/routes/settings/plugins/`, `registry.tsx`, `packages/web/src/api/plugin-marketplace.ts`, `workspace-tools.tsx`, `skipped-plugins-banner.tsx`, a browse e2e test | S2 |
| 2 | **S4. Management routes** (design-first) | `plugin-marketplace/manage/`, `server/plugin-marketplace-routes.ts`, `server/server.ts`, contract and API client for management, the rules in `docs/plugins.md` and `docs/remote-access.md`, the text of `remote-settings-cli.ts`, `CHANGELOG.md` | S1, S2 |
| 3 | **S5. Installed tab, review and changes** | `packages/web/src/routes/settings/plugins/`, `packages/web/src/api/plugin-management.ts`, install e2e test | S3, S4 |
| 3 | **S6. Author guide and close-out** | `docs/plugin-guide.md`, `docs/plugins.md`, `plugins/reports/package.json` (keyword), ADR 0092 to Accepted, this spec to done | S5 |

S6 follows S5. S3 is useful alone: it shows the list with the CLI command on every cockpit.

**Acceptance of each slice:**

- **S1:** `inspect` leaves the home byte-identical and works while another command holds the lock. A moved branch gives
  `digest-mismatch` with an unchanged `plugins.json`. Every error code has a test. No plugin code runs.
- **S2:** fixture servers prove the merge, the tiers, the spoof cases (false `repository`, fork, foreign scope), offline, 429 and
  damaged cache. The structural tests pass.
- **S3:** each state of the page table has a test. Screenshots on desktop and phone, light and dark.
- **S4:** each row of the operation, installed-state and process tables has a test. A timer in the server keeps running
  on time during an install of a large package.
- **S5:** the e2e test installs, updates and removes from a fixture registry, and refuses a changed package. After a restart the plugin is `active`.
- **S6:** a live run installs the Webhooks plugin from npm in a separate cockpit. All structural checks pass with no gap.

**Phase exits on main:**

| Phase | Exit |
| --- | --- |
| 1 | `hsq plugins inspect` and `install --expect-digest` work on the live Webhooks package. The browse route answers from the live registries. The structural checks pass |
| 2 | A hosted cockpit without `settingsAdmin` browses, and each mutation gives 409. The API installs a plugin on a local cockpit |
| 3 | Every acceptance criterion of hearsay-tools/squawk#5836 has evidence on main |

**Outside this repository:** `hearsay-tools/squawk-plugin-webhooks` has the topic `squawk-plugin`, so its package and its
repository show as one entry. The [plugin template](https://github.com/hearsay-tools/squawk-plugin-template) has the npm
keyword, and its README tells the author to add the topic.
