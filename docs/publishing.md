# Publishing — stable releases and npm previews

## Package identity

Release tools read the shared `productIdentity` data through `product-identity.mjs`
or the same source module. Since the rebrand release (v0.18.0), stable, dev, nightly
and PR archives select the new scoped package and no new-name alias package: npm refuses the unscoped name `hsq` as too
similar to existing names (owner decision A1, 2026-11-11). Users install
`@hearsay-tools/squawk` or run it once with `npx -p @hearsay-tools/squawk hsq`.
Release outputs carry that run command (`runCommand`, `tagCommand`, `installLines`)
in place of an alias name. Source workspace names stay unchanged: build
commands and type imports still use those names. Version stamping updates source
versions only. A single `publicationManifests` projection changes the service name
in a disposable pack copy. Trusted PR archive validation uses that same projection.
A failed pack or publish removes the copy and leaves source manifest bytes intact.
The version-bump PR therefore remains a version-only change.
The copy retains the source commit as `gitHead`, so stable-release retries can
verify a version that npm already has.

## Release channels

- **Stable releases** (`latest`) are **owner-driven and manual**: a maintainer
  runs the [`Release`](../.github/workflows/release.yml) workflow from the
  Actions tab (`workflow_dispatch`) and picks the version bump. A merge to `main` never moves
  `latest`. The workflow separates verification from publishing so that a
  registry failure does not invalidate the test results. The publish job
  authenticates with **npm trusted
  publishing** (OIDC): no `NPM_TOKEN` in the job, provenance attached
  automatically.
- **Previews** are **CI-driven**: every green push to `main` publishes the
  `dev` dist-tag through the `publish-snapshot` job in
  [`ci.yml`](../.github/workflows/ci.yml).
  Same-repository PRs prepare archives after verification, without credentials.
  [`publish-pr-snapshot.yml`](../.github/workflows/publish-pr-snapshot.yml)
  then validates the current PR head, successful CI attempt, artifact identity,
  package names, versions, and exact sibling pins before publishing with
  `NPM_TOKEN`. Its trusted publisher never builds or executes PR code; validated archive files are repacked
  before npm receives them with lifecycle scripts disabled. Forks never publish.
- **Nightlies** are **clock-driven**: [`nightly.yml`](../.github/workflows/nightly.yml)
  publishes a [verified `main` build](#nightlies) under the `nightly` dist-tag.
  Run it with `npx -p @hearsay-tools/squawk@nightly hsq`. The workflow also runs
  on demand from the Actions tab. It authenticates with `NPM_TOKEN`.

| Channel | Workflow | Authentication | Provenance |
|---|---|---|---|
| `latest` (stable) | `release.yml` (`production`) | OIDC trusted publisher — no npm credential in the job | automatic (do not pass `--provenance`) |
| `pr-<N>` | `publish-pr-snapshot.yml` | `NPM_TOKEN` | `--provenance` |
| `dev` | `ci.yml` `publish-snapshot` | `NPM_TOKEN` | `--provenance` |
| `nightly` | `nightly.yml` | `NPM_TOKEN` | `--provenance` |
| drop `pr-<N>` dist-tag | `npm-preview-cleanup.yml` | `NPM_TOKEN` (`npm dist-tag rm`; OIDC does not cover this command) | n/a |

Only the stable path uses OIDC. Each package has one trusted publisher;
npm checks the calling workflow filename (`job_workflow_ref`), so sharing a
reusable workflow would not give the preview jobs the same identity.

The release stamps all four source workspaces at the same version. Only the
service ships. Its only binary is `hsq`.

| Package | Ships? | What it is |
|---|---|---|
| `@open-mercato/cezar-contract` | **no — `private`** | the HTTP contract schemas (`packages/contract`) |
| `@open-mercato/cezar-api-client` | **no — `private`** | the typed client (`packages/api-client`) |
| `@hearsay-tools/squawk` | yes | the service + CLI, ships the built cockpit (`packages/cezar`, renamed in the pack copy) |
| `@open-mercato/cezar-web` | **no — `private`** | the cockpit SPA (`packages/web`) |

The workspace root is private and is not in the release.

**Private ≠ excluded.** A private package is stamped like everything else — its
version moves in lockstep and every pin against it is rewritten — it is
simply never handed to npm. Leaving one behind is what made a version-bump
commit fail `npm ci` (#35): consumers demanded `^<new>` while the unstamped
manifest still said `<old>`, so npm fell through to the registry and missed.

The api-client is consumed inside the workspace (the cockpit bundles it from
source, the service's tests import it) and stays unpublished until its surface
stops moving: it still carries the hand-written DTOs, which shrink family by
family as routes are converted, so publishing now would advertise a contract
that changes materially every release. Publishing a private package is one
line — delete `"private": true` from its manifest; the release code reads npm's
own flag and needs no change. A newly public name still needs a first token
publish (trusted publishers are configured on an existing package) and then
its own trusted-publisher row plus a token grant — see the admin setup below.

## Stable releases

Run **Actions → Release → Run workflow** from `main` (or a `release/*` maintenance
branch) and choose a bump:

| Bump | Effect (base `0.1.5`) |
|---|---|
| `patch` | `0.1.6` |
| `minor` | `0.2.0` |
| `major` | `1.0.0` |
| `existing` | publishes the version already committed to `packages/cezar/package.json` |

One dispatch takes one **candidate commit** through every stage
([`release.yml`](../.github/workflows/release.yml), spec
[`2026-11-11-one-full-run-delivery-pipeline.md`](../.ai/specs/2026-11-11-one-full-run-delivery-pipeline.md)
§ Release):

1. **Plan.** The candidate on `main` is the newest commit whose `ci.yml` push run
   passed. Every `main` commit passed the full suite in the merge queue, so the
   candidate can be older than the dispatch commit. On a `release/*` branch no queue
   verified the head, so the release runs the full suite
   ([`full-suite.yml`](../.github/workflows/full-suite.yml), the merge-group jobs of
   `ci.yml`) on it first. The version comes from that commit's manifest. The plan
   then checks the [gates](#release-gates). Last, it checks that each
   [released plugin](#the-plugins) accepts the new version.
2. **Build.** A job without `id-token: write` and without the `production`
   environment installs and builds the package from the candidate commit. It uploads
   the build outputs with a manifest of
   their sha256 hashes, and passes the manifest's digest to later jobs as a job output.
   See [The release build](#the-release-build).
3. **Stage.** The workflow publishes `<version>-rc.<n>` of the candidate under the
   `next` dist-tag, with exact pins between the packages. The stable version is not
   staged: a dependent that uses a caret range would match any
   stable version, whatever its dist-tag; a caret range does not match a prerelease.
4. **Test the published candidate**
   ([`release-candidate-tests.yml`](../.github/workflows/release-candidate-tests.yml)).
   [`scripts/release-smoke.mjs`](../scripts/release-smoke.mjs) waits up to 15 min until
   the registry lists the new version (npm processes a publish for minutes) and up to 5 min more until it
   serves the version's tarball, then installs the candidate
   from the registry into an empty prefix, boots it and loads the cockpit, then boots
   the version its stable dist-tag holds now (`latest`, or `latest-x.y` on a maintenance
   line) on a fresh home and project and upgrades it to the candidate. On Windows the
   upgrade half is skipped when that version is 0.18.0 or older: its registry refused
   Windows paths (hearsay-tools/squawk#3493), so it holds no project to keep.
   It runs on Linux, macOS and Windows, on the `engines.node` floor and the current
   LTS. The browser specs run shuffled on the candidate's source commit: the published
   bundle has no e2e mode. The newest release of each plugin runs its own tests on the
   candidate ([The plugins](#the-plugins)).
5. **Promote.** The gates are checked again, so a blocker opened during the
   candidate tests stops the release. Then `scripts/release.mjs` publishes the stable
   version of the same build under the planned stable tag (`latest`, or `latest-x.y` for
   a maintenance release below `latest`). It checks that every published name's
   stable dist-tag points to that version. Stable workspace dependencies use
   caret ranges.
6. **Verify.** A read-only job installs the promoted version of `@hearsay-tools/squawk` and
   boots it. This install runs the published package's own scripts, so it runs outside
   the job that holds the OIDC token.
7. **Finalize.** After both checks pass, a job without the OIDC token opens a
   version-bump PR and cuts a GitHub Release tagged `v<version>` at the candidate
   commit. The bump PR targets the dispatched branch; the workflow never pushes to
   that branch.

The release scripts run from the dispatch commit; the package is built from the
candidate commit in `source/`. No checkout keeps a token while dependencies install and the builds
run; only the version-bump push gets one, with Git hooks off. Both publishing jobs are gated behind the `production`
environment, so a release can require reviewer approval — and the trusted publisher
on npmjs.com is pinned to that same environment name. Outside Actions, with neither
`NODE_AUTH_TOKEN` nor the OIDC request env, the script degrades to a loud dry run.

`next` and `latest` never move backwards, on any published name. A maintenance-line candidate below the
current `next` stages under `next-<major>.<minor>`, and a maintenance release below
the current `latest` publishes under `latest-<major>.<minor>`. A release from `main`
must be above `latest`: merge the pending version-bump PR first.

### The release build

Only `stage` and `release` hold `id-token: write`, which npm trusted publishing
accepts. Neither job installs dependencies, restores a dependency cache or runs a
build, so no install script or build step can request the token
(hearsay-tools/squawk#3321). The `build` job does that work with read-only
permissions. [`release-build.cjs`](../.github/scripts/release-build.cjs) `pack` copies
the candidate's `packages/cezar/dist`, `packages/cezar/web/dist` and generated
`packages/cezar/README.md` into the `release-build` artifact, with `release-build.json`:
the source commit and the sha256 of every file.

The artifact is package data only. Nothing in it runs in a publishing job:
`scripts/release.mjs` imports its modules from `packages/cezar/src` of the dispatch
checkout, and Node strips their types, so no install script or build step could have
changed the code that runs with the token.

Each publishing job checks out both commits, downloads the artifact and runs
`release-build.cjs verify` before `scripts/release.mjs`. It stops before `npm publish`
when the manifest's sha256 differs from the `build` job's `digest` output, the commit
differs from the plan or from the `source/` checkout's `HEAD`, a file is changed,
missing, extra, a link, or outside the build outputs, or a required file is absent. Then
it copies the outputs into `source/`. Checked-in files (the manifests, `src` of
`contract` and `api-client`) come from the checkout of the planned
commit, and `scripts/release.mjs` stamps the manifests there. `finalize` stamps the bump
commit with the same source tooling.

A rerun of a failed publishing job reuses the build's artifact and digest. A new
dispatch builds again.

### The plugins

The plugins and Squawk release apart, so a Squawk change can break a plugin that users have
([ADR 0088](adr/0088-unbundle-webhooks.md)). [`.github/plugin-checks.json`](../.github/plugin-checks.json)
is the one list of the plugins that CI tests. [Pull requests](sdlc/ci.md#plugin-check) test the pinned `commit`
of each entry. Nightlies and releases test the newest release of each entry that names where users get it:

| Field | Meaning |
|---|---|
| `package` | Users install the npm package. Its release is `latest`, and its source is the tag `v<version>` |
| `branch` | Users install from Git. The newest commit of the branch is the release |
| neither | The plugin has no release. Only pull requests test it |
| `unstable` | The plugin uses unstable entries, which can change in each version. A rollback does not test it |

**The range check.** The plan of a release reads `engines.squawk` of each newest release with Squawk's own range
rules, and stops when one refuses the new version. This takes seconds and nothing is on npm yet. `X.Y.Z-rc.N` is
published again as `X.Y.Z`, so a plugin must accept both. A nightly is checked as itself only, in its tests. A
rollback skips this check.

**The tests.** The candidate tests have one `plugin` job for each plugin. It runs
[`scripts/release-plugin-compat.mjs`](../scripts/release-plugin-compat.mjs) on Linux for each release candidate and
nightly, with `contents: read` and no secret:

1. It installs the candidate from npm. A candidate with its own Webhooks
   (`dist/features/webhooks`, or `dist/webhooks` in 0.19.0 and older) refuses the Webhooks plugin, and
   its users do not need it. The job then passes, and the step summary says that no plugin
   test ran. Only a [rollback](#rolling-back) to such a commit gives this result.
2. It finds the newest release and checks its range again, because the plugin can change after the plan.
3. It downloads the source of that release and runs `hsq plugins compat` with the candidate, and with the npm
   package of the plugin if it has one. A plugin that has Playwright in its dependencies gets a browser.

   The browser tests of the Webhooks plugin start the cockpit with the test tools of the candidate. A
   candidate without `hsq plugins compat` (0.20.0 and older) does not have them. For such a
   candidate the job runs only the server and screen tests (`test:modules`), and the step summary says that no
   browser test ran. A failed test still stops the release.

A maintenance branch has its own copy of the list and the script. When the newest release of a plugin no longer
accepts the older Squawk line, remove `package` or `branch` from that entry on the `release/*` branch: its users
keep the plugin version that they have.

A failure stops the release, and its message says what to do:

| Failure | Do |
|---|---|
| A plugin refuses the candidate or its stable version | Release a plugin version whose `engines.squawk` accepts both, then run the job again |
| A plugin test fails | Undo the Squawk change that broke the plugin, or make it a planned break |
| npm, GitHub or the browser download did not answer | Run the job again |

**The range of our plugins** ends at `<1.0.0`, so a new Squawk version needs no new plugin version. The tests above
find a break, not the range. hearsay-tools/squawk#6318 decides if the range stays the contract.

**A planned break** of an entry that a plugin uses has this order:

1. Release a plugin version that works with the old and the new Squawk.
2. Merge the Squawk change.

In the other order each nightly and each release candidate fails until step 1 is done.

### Release gates

| Gate | Release | Rollback |
|---|---|---|
| The last stable version was published 24 hours ago or more (npm `time`) | refused within 24 hours | not checked |
| No open issue carries `release-blocker` | refused | refused, except the blocker the Release workflow filed for the `latest` version it replaces, and blockers named in `ignore_blockers` |
| The newest finished Nightly run that tested a published package passed (its `Release candidate result` job) | refused | not checked: a failed rehearsal files a blocker, and the blocker rule decides |
| The newest release of each [plugin](#the-plugins) accepts the version | refused | not checked |

The plan checks every gate; the promotion checks the blocker and rehearsal gates
again, and the candidate tests check the plugins again. A retry after a failed candidate is not a second stable release, so the
24-hour rule does not refuse it. It takes the same stable version with the next
`rc` number, once its blocker is closed.

A failed candidate publishes no stable version and leaves `latest` unchanged. The
`blocker` job files a `release-blocker` issue (marker
`<!-- cez-release-blocker:v1:release:<version> -->`); a repeat failure of the same
version comments on it. A failed install of the scoped package after promotion files
the same issue: that version is on `latest`, so [roll back](#rolling-back).
So does a failed dist-tag check after promotion, which also stops the bump PR and the
GitHub Release until a rerun passes, and a stable publish that stopped after some names
already carry the version. The dist-tag check reads each tag again for up to 10
minutes, because the registry CDN can serve the old tag for a few minutes after
`npm publish`. A publish that failed before any name reached the registry
files nothing: a rerun retries it. Before each publish, the workflow also checks that the
candidate commit publishes the names the plan checked.

### Rolling back

The candidate must declare an `hsq` binary. Release tooling drops all other
bin names from the publication copy, even when the candidate predates this rule.

Dispatch **Release** from `main` with `rollback` checked (a rollback replaces the global
`latest`, so a maintenance branch refuses it). It releases the last good stable commit
again as the next patch version: the commit of the newest stable tag below `latest`
(or the tag in `rollback_to`), published as the next patch version above `latest`
(`1.2.2` after a broken `1.2.1`) through the same
stage, candidate tests and promotion. A rollback ignores the bump input and the
24-hour rule. The blocker that the failed release filed does not stop it; every
other open `release-blocker` does, unless the dispatch names it in `ignore_blockers`
as not affecting the rollback commit. Its version-bump PR records the new version
on the dispatched branch's head, not on the old commit.

Moving the `latest` dist-tag back to the old version is not a rollback:

- an installed newer version stays: update checks and `npm install -g` compare
  versions, and the old version is lower;
- a dependent that names its runtime with a caret range resolves the
  highest matching stable version, the broken one, whatever `latest` says;
- the next release computes its version from the manifests and the registry, so a
  moved tag hides the broken version without retiring it.

A new, higher patch version from the good commit reaches every one of those paths.

### Release changelog

Each new GitHub Release includes a commit changelog alongside the published
package versions and installation command. Its base is the highest stable
`v<major>.<minor>.<patch>` tag below the new version that is an ancestor of the
published source commit. Preview tags, the current release tag, newer versions,
and tags on unrelated branches are excluded, including for maintenance releases.
The range excludes the base commit and includes the published source commit;
it never includes the later version-bump commit. Annotated and lightweight tags
both work. Without a previous stable tag, the first release lists all reachable
history. The inline list shows newest commits first and is bounded to about 60 KB;
large ranges include an omitted count and a link to the full history or comparison.
Long subjects are shortened, with each commit linked to its full message.
A release at the same commit as its predecessor reports no new commits.

Notes link each commit and the full comparison using commit IDs. A hidden marker
records the original range so retries stay identical even after tags are added or
moved. Finalization regenerates the notes from that range and requires an exact
body match; it never appends a second changelog or overwrites edited notes.
Full Git history is required (the Release workflow already uses `fetch-depth: 0`).
Older releases containing only matching package and installation details remain
reusable without a retroactive changelog update.

The fork's first release, [v0.11.0](https://github.com/hearsay-tools/cezarion/releases/tag/v0.11.0),
was backfilled from upstream [v0.10.0](https://github.com/open-mercato/cezar/releases/tag/v0.10.0)
(`1912f2f2aefe2596a72b6a21eef053682f64dda8`): 73 commits, with the original
package and installation details preserved. Later releases use the fork's own tags.

### Retrying an interrupted release

Publication, the version-bump PR, and the GitHub Release have separate outcomes
in the workflow summary. A failed bump PR leaves the job failed and visible, but
does not prevent GitHub Release finalization after successful npm publication.
The summary confirms the tag only after resolving it to the published source
commit; npm success alone does not prove that a tag or Release exists.

Retry the release job from the **same source commit and bump input**. Packages
already published at that version count as successful publication only when npm’s
`gitHead` matches the checkout commit. A different or missing published source
stops the run before GitHub finalization; it never advances the version automatically.
Merge the original version-bump PR before dispatching a new release from newer code. For
patch/minor/major releases, finalization regenerates the lockfile and compares the
expected full tree and source parent with `release/v<version>`. A matching branch
keeps its original commit, even if the retry would create a different commit
timestamp. A matching open or merged PR is reused; a deleted branch belonging to
a matching merged PR stays deleted. A matching GitHub Release and source tag are
also reused. The `existing` input needs no bump PR.

### Release App setup

Stable patch/minor/major releases create the version-bump PR with a short-lived
GitHub App installation token. This emits native `pull_request` CI, so the real CI
aggregate appears in the PR and satisfies the existing branch ruleset. This is
maintainer infrastructure; Squawk users do not configure an App.

An organization owner (or someone permitted to manage and install GitHub Apps)
performs this setup once:

1. Open [the organization's new App form](https://github.com/organizations/hearsay-tools/settings/apps/new).
   Choose a unique name, such as `cezarion-release`, and use this repository's URL
   as the homepage. Disable **Webhook → Active**. No callback, webhook server,
   or user authorization is needed. Select **Only on this account**.
2. Grant **Repository permissions → Pull requests → Read and write**. Metadata
   read is automatic. Leave other permissions unset; this App does not push
   commits, publish packages, post checks, or bypass branch rules.
3. Install the App on `hearsay-tools`, selecting only `squawk`.
4. In [Actions repository variables](https://github.com/hearsay-tools/squawk/settings/variables/actions),
   add `RELEASE_APP_CLIENT_ID` using the App's Client ID (`Iv…`), which is
   different from its numeric App ID, and `RELEASE_APP_BOT_LOGIN` using the
   exact App slug plus `[bot]` (for example, `cezarion-release[bot]`).
   The slug is the final component of the App's public `/apps/<slug>` URL,
   not its display name. The workflow checks it against the minted token's App.
5. Generate a private key on the App settings page. Put the entire PEM, including
   its BEGIN/END lines, in repository secret `RELEASE_APP_PRIVATE_KEY` under
   [Actions repository secrets](https://github.com/hearsay-tools/squawk/settings/secrets/actions).
   Do not put the key in chat, source control, or a repository variable.

Optional permissions for the CI control plane. **PR Readiness**
(`pr-readiness.yml`) mints its own short-lived tokens from
the same App and degrades quietly when a permission is missing:

- **Organization permissions → Projects → Read and write** lets it sync the
  board. Without it, the board sync skips.
- **Repository permissions → Actions, Checks, Contents and Commit statuses →
  Read-only** (with Pull requests above) moves its API reads onto the App's own
  rate limit, away from the repository's `GITHUB_TOKEN` budget. Without them,
  the reads use `GITHUB_TOKEN`.

**Repository permissions → Contents → Read and write** lets
`refresh-test-durations.yml` arm auto-merge on its refresh PR. Without it, that
workflow warns and leaves the PR for a human to queue. The `main` ruleset has
no bypass actors, so this grant cannot push to `main` or skip its checks.

The release job validates the settings and mints a repository-scoped token before
npm publication. Missing settings, failed token creation, or a mismatched bot
login stop the job before publishing. The `existing` release mode needs no App,
because it opens no bump PR. Keep the key in GitHub Secrets and rotate it there
when needed; the token action revokes each installation token at job completion.

In the release job, only `pulls.create` uses the App client. Branch pushes, PR lookups, CI lookups,
tags, and GitHub Releases retain the normal workflow credentials. The App token
is never passed to checkout, build commands, or CI verification. The release
job needs only Actions read permission to observe native CI. Both CI and review
recognize the exact configured bot while preserving the existing manifest-only,
live-head, and version-stamp guards. Legacy `github-actions[bot]` bumps remain
recognized. An arbitrary bot or a configured human login gets no skip.

After this workflow change merges, run the next intended patch/minor/major
release from the updated branch. Its PR should be authored by the App; CI should
start with event `pull_request`, skip Vitest/cockpit only for a verified
bump, and show **Unit, build, E2E, and package** passing in the PR Checks tab.
Confirm with `gh pr checks PR_NUMBER --required`. A successful Actions run alone
is insufficient evidence. This final live check requires the App setup and the
merged trusted CI classifier; a pre-merge PR still uses the old base workflow.

### Recovering missing version-bump CI

Release finalization waits up to 55 seconds for native PR CI on the exact bump
head. It reuses active native CI, accepts success only when the required aggregate
passed, and reports failed runs with their URL so a maintainer can rerun them.
It never dispatches over native CI: the two events share a concurrency group,
so a dispatch could cancel the eligible run. A retry reuses the original PR and
branch without editing or reopening either.

If native CI never appears, check the App installation, token permissions, and
CI base-branch filter (`main` or `release/**` maintenance branches).
Re-running an old release retains its old workflow code. A PR created with
`GITHUB_TOKEN` before this change still needs a maintainer close/reopen once to
emit the eligible event. Do not publish another version to recover that PR.

The legacy diagnostic helper remains available:

```bash
node .github/scripts/release-ci.cjs OWNER/REPO PR_NUMBER EXPECTED_HEAD_SHA
```

It validates the current head, reuses active verification, or dispatches `ci.yml`
with `pr_number`. A completed successful dispatch returns `verified-only` with
`mergeEligible: false`; it does **not** unblock merging. `active` and `dispatched`
are also pending verification, not success. Native run results carry
`mergeEligible: true`. The eligibility flag describes the event, not whether
other merge requirements are satisfied.

A PR-aware diagnostic dispatch checks the live repository, head, base, configured
bot, complete file list, and version stamps before skipping Vitest/cockpit. It
loads the classifier from the trusted base and verifies `refs/pull/<N>/merge`.
Missing or invalid metadata keeps the full matrix on `github.sha`. Older release
branches without the `pr_number` input may reject the helper with 422; a bare
`gh workflow run ci.yml --ref release/vX.Y.Z` runs their full verification but
still cannot satisfy the PR's required check.

PR #463 demonstrated the distinction: dispatch
[35653389412](https://github.com/hearsay-tools/cezarion/actions/runs/35653389412)
passed with the intended skips but was excluded from required checks. The
reopened PR's native [35704415743](https://github.com/hearsay-tools/cezarion/actions/runs/35704415743)
passed and unblocked it. A Checks API probe using `GITHUB_TOKEN` was also excluded,
so no synthetic publisher is used. See GitHub's
[required-check event restrictions](https://docs.github.com/en/pull-requests/how-tos/merge-and-close-pull-requests/troubleshooting-required-status-checks#checks-from-some-workflow-jobs-are-not-evaluated)
and [workflow triggering rules](https://docs.github.com/en/actions/how-tos/write-workflows/choose-when-workflows-run/trigger-a-workflow).

### Release finalization conflicts

Conflicting branch contents, a different source parent, a closed unmerged PR, or
a different release/tag produce an error with a recovery link. No existing remote
work is overwritten. Inspect the linked comparison or Release and resolve the
mismatch manually before retrying; do not delete or force-push another person's
work to make a retry pass.

If PR creation reports **“GitHub Actions is not permitted to create or approve
pull requests”**, an administrator must enable **Settings → Actions → General →
Workflow permissions → Allow GitHub Actions to create and approve pull requests**.
The job also needs `pull-requests: write`, which this workflow already declares.
An organization or enterprise policy may prevent enabling the repository setting;
ask that administrator to allow it, or open the PR manually using the comparison
link printed in the error. Repository default workflow permissions can remain
read-only. See [GitHub's permission documentation](https://docs.github.com/en/repositories/managing-your-repositorys-settings-and-features/enabling-features-for-your-repository/managing-github-actions-settings-for-a-repository).

For the interrupted `0.12.1` release in issue #192, the original branch is
[`release/v0.12.1`](https://github.com/hearsay-tools/cezarion/tree/release/v0.12.1).
[Open its bump PR against main](https://github.com/hearsay-tools/cezarion/compare/main...release%2Fv0.12.1?expand=1)
if the permission remains disabled. Opening that PR does not create the GitHub
Release: check the Release and tag outcomes separately.

**[Re-runs retain their original source commit](https://docs.github.com/en/actions/how-tos/manage-workflow-runs/re-run-workflows-and-jobs).**
Re-running run `34386025582` will not pick up this fix after it merges. Do not dispatch a new patch from a
newer source merely to recover that publication: it may reuse a published version
for different code. For that historical run, recover the PR through the link
above and have a maintainer create or verify `v0.12.1` and its GitHub Release at
the original published source `d9d3c542fdd0fa06ded6089656513ee5c5090eaf`, listing
`@wjarka/cezarion@0.12.1` and `cezarion@0.12.1`. Inspect any existing tag or Release
before creating it. Issues #213 and #214 confirmed that later dispatches reused
`0.12.1` from newer commits and created a tag at `7e986833` even though both npm
packages record `d9d3c542` as their source. The source check prevents that false
success. An existing incorrect tag requires explicit maintainer repair; the
workflow never moves it automatically. Subsequent runs using the fixed workflow support retries as
described above.

## Nightlies

Every night at **03:17 UTC**, [`nightly.yml`](../.github/workflows/nightly.yml)
rehearses the release. It takes the commit a release would take (the newest `main`
commit whose `ci.yml` push run passed), runs the full suite on it
([`full-suite.yml`](../.github/workflows/full-suite.yml)), publishes it under the
`nightly` dist-tag, and runs the release-candidate tests on the published package.
A failure of any of these files a `release-blocker` issue (one open issue; a repeat
comments on it), and the Release workflow refuses a stable release until the newest
finished rehearsal passed.

```bash
npx -p @hearsay-tools/squawk@nightly hsq
npx -p @hearsay-tools/squawk@0.18.1-nightly.20261201.126 hsq  # example version
```

The version is named after the **day it was cut** — `<base>-nightly.<YYYYMMDD>.<run_number>`
— so the version list reads as a calendar and a user can tell how old their build
is without looking anything up. The run number trails the date so an on-demand cut
never collides with the scheduled one; both are numeric semver identifiers, so the
ordering stays chronological.

**Manual runs:** Actions → Nightly → *Run workflow* (from `main`). It publishes
immediately, even if nothing has merged since the last one — that's what the
`force` input defaults to. A *scheduled* run skips itself when `main` has not moved
in 24 hours, because that build is already the one tagged `nightly`.

The channel is requested **by name** (`HSQ_RELEASE_CHANNEL=nightly`), never inferred
from the event, so no other workflow's manual dispatch can cut a nightly by accident;
`computeSnapshot` additionally re-checks that the ref is `main`. Nightlies are
prereleases under an explicit dist-tag like every other snapshot — they can never
become the default install.

## Preview channels

| Event | Version (example) | dist-tag | Install |
|---|---|---|---|
| same-repo PR, CI green | `0.18.1-pr482.123` | `pr-482` | `npx -p @hearsay-tools/squawk@0.18.1-pr482.123 hsq` |
| push to `main` | `0.18.1-dev.124` | `dev` | `npx -p @hearsay-tools/squawk@dev hsq` |
| nightly cut of `main` | `0.18.1-nightly.20261201.126` | `nightly` | `npx -p @hearsay-tools/squawk@nightly hsq` |

Every merge to `main` refreshes `dev` after a green CI run. The nightly channel
above is a dated calendar cut; stable `latest` stays owner-driven.

Version scheme: `<base>-<channel>.<run_number>`, with `.<run_attempt>` appended
on re-runs so no publish ever collides. Prerelease versions under explicit
dist-tags are invisible to a plain `npx -p @hearsay-tools/squawk hsq`, which keeps resolving
`latest`.

The release stamps every workspace in lockstep, with each intra-release
dependency **pinned to the exact snapshot version** — so a preview always runs
exactly the code it was built from. The [package identity](#package-identity) determines the
published service name. The stamper rewrites each workspace pin in the
dependency section that declares it.

On every PR snapshot the job upserts one sticky comment (marker
`<!-- cezar-npm-preview -->`) with the exact copy-pasteable commands. When a PR
closes, [`npm-preview-cleanup.yml`](../.github/workflows/npm-preview-cleanup.yml)
best-effort removes its `pr-<N>` dist-tag from every package (the versions
themselves stay — npm allows unpublish only within 72 hours, and untagged
prereleases are inert).

## Pieces

| Piece | Role |
|---|---|
| `packages/cezar/src/release/snapshot.ts` | pure decisions: channel/version/dist-tag, install lines (unit-tested) |
| `packages/cezar/src/release/manifests.ts` | the shared stamper: which manifests exist, and how each pins the next (unit-tested) |
| `scripts/release.mjs` | stable orchestrator: stamps manifests, `npm publish` of a planned candidate (`next`) or stable version (`latest`) via OIDC, no `--provenance`; `--stamp-only` for the bump PR; loads its modules from `packages/cezar/src`, so it needs no build (e2e-tested) |
| `.github/scripts/release-plan.cjs` | the candidate commit, the versions and dist-tags, and the release gates (unit-tested) |
| `.github/scripts/release-blocker.cjs` | the `release-blocker` issue of a failed candidate, promotion or rehearsal |
| `scripts/release-smoke.mjs` | install a published version from the registry, boot it, load the cockpit, upgrade from `latest` |
| `scripts/release-plugin-compat.mjs` | check that each released plugin accepts a version, and run the tests of the newest release of one plugin on a published version |
| `scripts/plugin-list.mjs` | read `.github/plugin-checks.json` and print the plugins that a job tests |
| `full-suite.yml` | the merge-group verification of `ci.yml` as a reusable workflow, for a `release/*` head and the rehearsal |
| `release-candidate-tests.yml` | the tests of a published candidate or nightly |
| `scripts/release-snapshot.mjs` | snapshot orchestrator: stamps manifests, `npm publish --tag <channel> --provenance` with `NPM_TOKEN`, emits result JSON (`--dry-run` supported; e2e-tested) |
| `ci.yml` → `publish-snapshot` | `main` push gate (`needs: verify`) and provenance permissions |
| `ci.yml` → `prepare-pr-snapshot` | same-repo PR archives after verification, without publishing credentials |
| `publish-pr-snapshot.yml` + `.github/scripts/pr-snapshot.cjs` | trusted artifact validation and publishing, current-head/attempt checks, sticky PR comment and summary |
| `nightly.yml` | the 03:17 UTC rehearsal: main-only guard, "did main move?" check, the verified candidate, the full suite, the same orchestrator with `HSQ_RELEASE_CHANNEL=nightly`, the published-package tests, a `release-blocker` on failure |
| `npm-preview-cleanup.yml` | dist-tag removal on PR close |

Guards: the job runs only for pushes and same-repo PRs (fork PRs get no
secrets, and `computeSnapshot` re-checks the head repo as defense in depth);
the dist-tag is always explicit so a snapshot can never become `latest`;
concurrency is non-cancellable so a publish never stops part-way through the
set. **Without the `NPM_TOKEN` secret a snapshot or nightly degrades to a loud dry
run and stays green** — those jobs still need the token (OIDC is only configured
for `release.yml`). A stable release with no trusted publisher fails, it does
not dry-run.

## One-time admin setup

On **npmjs.com**, signed in as an account with maintainer access to
`@hearsay-tools/squawk`:

1. Open the package under the `@hearsay-tools` npm organization.
2. Select Settings → *Trusted Publisher* → GitHub Actions, then:
   - Organization or user: `hearsay-tools`
   - Repository: `squawk`
   - Workflow filename: `release.yml` (filename only, including the extension)
   - Environment name: `production` (must match `release.yml`'s `environment:`)
   - Allowed actions: `npm publish`
   npm does not verify this form when you save it, and it matches the
   repository by `owner/repo` string rather than numeric GitHub repository ID.
   A mismatch — including after a GitHub repository rename (such as moving from
   `hearsay-tools/cezarion` to `hearsay-tools/squawk`,
   `hearsay-tools/squawk#4405`) — only shows up as `E404`
   (`404 Not Found - PUT https://registry.npmjs.org/<name> - Not found`) on the
   next `Release` run, with no `Signed provenance statement` line, not
   `ENEEDAUTH`. The package can already exist; npm still answers 404 when this
   workflow is not a trusted publisher for it.
   Configure the trusted publisher **before** the next `Release` run — the
   publishing jobs carry no token, so a missing or stale publisher is a failed
   publish, not a dry run. If a publish fails before any package reaches npm
   (for example, on a Trusted Publisher mismatch for `@hearsay-tools/squawk`),
   no `release-blocker` is filed and re-dispatching the same bump once fixed
   starts a fresh run. If a stable publish stops partway after some name
   already carries `<version>`, the `blocker` job files a `release-blocker`
   issue and `recheckGates` checks open blockers (and the latest Nightly
   rehearsal) again before promotion; fix the cause and close that blocker,
   then retry the **original run** (same source commit and bump) rather than
   dispatching a new run — `planRelease` refuses a new dispatch when that
   version is already published or within the 24-hour cooldown, and
   `scripts/release.mjs` skips an already-published `name@version` only when
   its published `gitHead` matches the checkout commit (see
   [Retrying an interrupted release](#retrying-an-interrupted-release)). Do not
   dispatch `existing` while git still holds the pre-bump version — that
   targets the old version, not the one already on the published names.
3. Keep a **granular access token** for the channels OIDC cannot cover
   (snapshots, nightlies, `npm dist-tag rm`). *Read and write*, **selected
   packages** `@hearsay-tools/squawk` only. Set an expiry per your policy (CI fails loudly with
   `E401`/`E404`/`EOTP` when it is wrong or lapses).
   - **Tick "Bypass two-factor authentication (2FA)"** under the token's
     *Security settings*. A granular token is NOT exempt from 2FA by default —
     the bypass is an explicit opt-in checkbox, and without it an account that
     enforces 2FA on writes makes the registry answer `npm error code EOTP`
     (one-time password required). It aborts *after* uploading the file list,
     so it reads like a mid-publish glitch rather than a credential problem.
     Hit live on #30: a token with read-write on all packages and the bypass
     box left unchecked failed with `EOTP` on `@wjarka/cezarion`. Correct
     scope is not sufficient; this box is the other half.
   - Do **not** answer an `EOTP` by relaxing the account's two-factor mode to
     *authorization only*. That weakens every package the account owns to fix
     one CI job; set the bypass on the token instead, which is scoped to that
     token alone. A classic *Automation* token bypasses 2FA by design and is
     the other valid answer, at the cost of no expiry and account-wide write.
   - Do **not** set Publishing access to *"Require two-factor authentication
     and disallow tokens"*. That is npm's "maximum security" recommendation
     once *every* publish is OIDC; here the token still has to publish
     prereleases and remove dist-tags. Leave it at *"Require two-factor
     authentication or an automation or granular access token"*.
   - npm has no "prerelease-only" token permission. A leaked `NPM_TOKEN` can
     still `npm publish --tag latest`. What the narrowing actually buys: the
     token can no longer create new packages, and only the preview / nightly /
     cleanup jobs receive it. Those jobs never pass `--tag latest`. The
     trusted publisher is the intended `latest` path, not an exclusive one.
4. After rotating the token, open the package’s Settings → *Publishing access*
   → **"Require two-factor authentication or an automation or granular access
   token"** (preview CI publishes with the token; humans still need 2FA).

On **GitHub** (this repository):

5. Settings → Secrets and variables → Actions → repository secret **`NPM_TOKEN`**
   with the narrowed token from step 3. Rotate the existing value rather than
   adding a second secret. `release.yml` does not read this secret.
6. Enable **Settings → Actions → General → Workflow permissions → Allow GitHub
   Actions to create and approve pull requests** for version-bump PRs. Organization
   policy may require an administrator to enable it there first. The workflows
   declare their own `permissions:` blocks, so repo-level Actions defaults can
   stay read-only. The `production` environment already gates the Release
   workflow; add reviewers there if a release should require approval.

Do not change upstream packages: `@open-mercato/cezar` and `cezar-cli` keep belonging to
upstream and are never written to from here.

## Verifying a preview

- The PR's sticky comment (or the job's step summary for branch pushes) has
  the exact command — e.g. `npx -p @hearsay-tools/squawk@0.18.1-pr482.123 hsq`.
- `npm view @hearsay-tools/squawk dist-tags` shows the active channels for Squawk.
- For a hosted cockpit, [check the installed service command](server-install/README.md#redeploying-a-new-version).
  A version on the `server-deploy` command selects the CLI, not the server build.

### Automatic failure reports

Failed Release and Nightly attempts create durable issues with job/step evidence.
See [failure reporting](failure-reporting.md) for matching, permissions, duplicate
handling, missing logs, and how to rerun a failed reporter without retrying a release.

Contributor and release builds install with pinned pnpm and the frozen
`pnpm-lock.yaml`. Release finalization refreshes only that lockfile after stamping
the workspace versions. Packing, publishing, and npm consumer-install tests
continue to use npm; end users do not need pnpm.

## Owner runbook for the npm rename

The owner performs registry writes. Agents
prepare and verify the patch and artifacts; they do not publish, move tags,
deprecate packages or unpublish versions.

New releases do not build `@wjarka/cezarion` or `cezarion`. Keep their published
versions available. The owner can mark both packages deprecated on npm and
verify the deprecation message in the registry. Never unpublish them.

Direct users to `@hearsay-tools/squawk` and the `hsq` command. Users with an
unmigrated home or project must first run `npx -p @hearsay-tools/squawk@0.19.0 hsq`
to migrate their state before they start the current version.
