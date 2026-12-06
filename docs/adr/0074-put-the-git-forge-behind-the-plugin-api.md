# Put the git forge behind the plugin API

Approved design: [forge plugin seam and bundled GitHub forge](https://github.com/hearsay-tools/squawk/blob/39efa00d380dcaec8490a88ea8019d9a817bbec1/.ai/specs/2026-11-28-forge-plugin-seam.md),
including the owner's eight decisions of 2026-11-28 (task `31e2c6bc`). Epic
hearsay-tools/squawk#4425, third version of step 5 of the
[plugin core roadmap](../../.ai/specs/2026-11-18-plugin-core-roadmap.md). Builds on
[ADR 0065](0065-define-the-core-by-a-layer-map.md),
[ADR 0069](0069-adopt-register-then-seal-registries-for-extension-tables.md),
[ADR 0070](0070-load-host-folder-plugins-and-export-the-runner-kit.md),
[ADR 0072](0072-add-a-launch-slot-and-load-bundled-feature-plugins.md) and
[ADR 0073](0073-add-server-slots-and-load-automations-as-a-bundled-feature.md).

## Decision

Squawk reaches a git forge only through a forge definition that a plugin registers with
`SquawkPluginApi.registerForge`. Squawk keeps autosave, `git push`, the PR title and the PR body;
the forge creates the PR and reads PR state, comments and merges. GitHub is the bundled feature
`packages/cezar/src/features/github/`, and a plain-JS host plugin in `<config>/plugins/` can add a
forge for another host. Paths below are under `packages/cezar/` unless noted.

### 1. The forge registry (`src/core/forge-registry.ts`)

- `SquawkPluginApi.registerForge(definition)` adds a `ForgeDefinition` to the twelfth
  register-then-seal registry (`core/registry.ts`), keyed by `id` and read in registration order.
  `src/boot.ts` seals it with the others; `src/core-registries.testkit.ts` seals it empty, and
  `src/built-in-forges.testkit.ts` registers the shipped GitHub forge for a test.
- A registration with a duplicate id, a missing required member or an async `matchRemote` is
  refused, and the plugin's whole staging is dropped (ADR 0070 section 3).
- A project's forge is the first definition whose synchronous `matchRemote({ host, owner, repo })`
  accepts the project's `origin` remote (decision 1). The bundled GitHub forge loads first, then
  host plugins by folder name. A `matchRemote` that throws warns once and counts as no match. No
  match means the project has no forge: its PR features hide, as they did without `gh`.
- `parseRemote` keeps a non-default HTTP(S) port in `host` and drops a default, SSH or git port.
- `forgeForPullRequest` and `pullRequestWebUrl` read an unsealed registry as empty instead of
  throwing, because the run store builds PR URLs in cold commands that never seal the forges.

### 2. The forge definition has a required part and optional members

- **Required on the definition:** `id`, `label`, `matchRemote`, `parsePullRequestUrl`,
  `pullRequestUrl`, `readPullRequest` and `mergedPullRequests`, and `open({ repoRoot, remote })`,
  which returns the project client. One definition serves every project of its forge; a method
  that names its repository sits on the definition, and a method that acts on one checkout sits
  on the project client.
- **Required on the project client:** `detect`, `webUrl`, `createPullRequest` and
  `pullRequestComments`.
- **Optional:** every other project-client member (`ForgeProjectClientOptional`: issue lists,
  search, item views, comment counts, checks, ref status, branch PRs, PR diff, merge state, ready
  and merge) and the PR wait methods on the definition (`ForgePrWaitMethods` in
  `core/forge-pr-wait.ts`: `resolvePullRequest`, `readMergeState`, `readChecks`, `watchChecks`,
  `workflowRuns`, `mergeProgress`, `requiredContexts`). A read route or poller that needs a missing member
  answers `{ available: false, reason }` in its own response shape; the merge route answers HTTP
  409 with `{ error }`.
- The plugin kit (`@hearsay-tools/squawk/plugin`) exports the definition types and three
  forge-neutral errors: `ForgeRateLimitedError` (pollers pause without a failure backoff),
  `ForgePrNotFoundError` (the PR diff route answers 404) and `PrWaitError` (the forge chooses the
  wait error code).

### 3. Squawk publishes; the forge creates the PR (`src/server/draft-pr.ts`)

- Draft PR saves the final work, pushes the task branch to `origin`, then calls the project
  client's `createPullRequest`. The run records the URL only when the forge's
  `parsePullRequestUrl` reads it back; otherwise the route answers "forge returned no PR URL".
- A dry run (`HSQ_DRY_RUN=1`) pushes nothing and formats its fake URL with the forge's
  `pullRequestUrl`.
- Server callers reach a project's forge through `src/server/project-forge.ts`
  (`resolveProjectForge`). `ServerPluginContext.resolveProjectForge` returns the matched
  definition's port.

### 4. PR records and PR waits accept any forge host

- The contract's run PR URL and `ciPrUrlSchema` accept `https://<host>/<owner>/<repo>/pull/N`
  and `/pulls/N` (decision 7). GitLab merge request URLs stay refused.
- A PR identity without `host` means `github.com`, so saved records read unchanged and no
  `runs.db` migration runs. `pullRequestKey` prefixes the host for any other host.
- `cezar_wait` with `kind: "pr"` reads the PR through the forge its URL names
  (`ci-wait/pr-wait-port.ts`, a `PrWaitPort` that fills the defaults of the optional methods).
  `until: "merge"` works on every forge by polling `readPullRequest`. `until: "checks"` needs
  `readChecks` and `until: "merge_or_blocked"` needs `mergeProgress`; without the method the
  wait is refused at registration with `unsupported_host` and a message that names the forge and
  the ability (decision 4). A host that no forge matches is refused with `unsupported_host` too.
- Archive-on-merge asks each PR host's forge in one `mergedPullRequests` batch per host. Auto-merge
  on a forge without merge methods blocks with "forge `<id>` cannot merge pull requests"
  (decision 5).

### 5. GitHub as a bundled forge (`src/features/github/`)

- The GitHub driver, the PR wait client (`features/github/ci-wait/`), merge observations and the
  GitHub branch ref status live in `features/github/`. Its `index.ts` calls `registerForge`
  only. The forge matches `github.com` only (decision 2); GitHub Enterprise is
  hearsay-tools/squawk#4477.
- No non-test file outside the folder imports it (`cez/bundled-feature-import`, no baseline).
  `lint/layers.json` names the folder `feature:github`; `feature:forge` and
  `feature:merge-observations` are gone, and the PR wait scheduler in `ci-wait/` is core.
- The forge routes stay in core, in `src/server/forge-routes.ts`, and dispatch through the
  matched forge (decision 6). They hold no GitHub code, so no forge plugin needs the GitHub
  feature (hearsay-tools/squawk#4478). Their `/api/v1/github/*` URLs get a forge-neutral name in
  step 6.
- `hsq plugins` prints a `forges:` line per plugin and `--json` adds `contributions.forges`
  (decision 8). Health `forge.kind` and the project list's `forge` carry the forge id as an open
  string. The cockpit shows the GitHub page only when `project.forge === 'github'` (decision 3);
  Draft PR, PR links, PR state and waits work on every forge.

## Consequences

- **A host can add a forge without a fork.** A plain-JS plugin with only the required members
  opens a draft PR, reads its state and comments, resolves a merge wait and archives the task
  family on merge, on a custom host with `/pulls/N` URLs
  (`src/plugin/external-forge-plugin.test.ts`, fixture `src/plugin/__fixtures__/external-forge/`).
- **Default GitHub behavior is unchanged.** `github.com` waits keep the native `--watch`, the
  GraphQL checks, merge progress and the shared request gate (`core/github-request-gate.ts`).
  Saved `github.com` records keep their keys and URLs.
- **The core is smaller.** `layer-import.baseline.json` went from 76 entries to 70.
- **Without `features/github/`** boot succeeds, `github.com` projects have no forge, their PR
  features hide and tasks complete (`src/workflows/absent-github-feature.test.ts`).
- **Deferred work.** Automations GitHub polling, repository cloning and `create-project` stay
  GitHub-only; GitHub Enterprise (hearsay-tools/squawk#4477); the GitHub cockpit views and the
  forge-neutral rename of the `/api/v1/github/*` URLs wait for step 6; the plugin API stays
  unstable until Squawk installs plugin packages from npm or git (ADR 0070 section 7).
