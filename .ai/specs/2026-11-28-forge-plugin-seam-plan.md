# Forge plugin seam — working plan
Status: active

Working slice plan for [the forge plugin seam spec](2026-11-28-forge-plugin-seam.md)
(epic hearsay-tools/squawk#4425). Delete this file when S6 merges and the epic closes.
Paths are under `packages/cezar/` unless noted.

## Execution order and shared files

S1 and S2 edit disjoint files and run at the same time. S3, S4, S5 and S6 run one after the
other, each against the `main` that holds its predecessor.

| Shared file | Owner | Others |
| --- | --- | --- |
| `src/lint/layer-import.baseline.json` | S1 (one entry), then S4 (five entries) | — |
| `src/lint/layers.json` | S4 (ci-wait modules to core), then S5 (`feature:forge` removed) | — |
| `src/plugin/api.ts`, `src/plugin/index.ts`, `src/plugin/cli.ts`, `src/boot.ts` | S1 | S5 deletes the bridge import from `boot.ts` |
| `packages/contract/src/health.ts`, `projects.ts` | S1 | — |
| `packages/contract/src/runs.ts`, `ci-wait.ts` | S2 | — |
| `src/server/completion-actions.ts` | S2 (URL parsing), then S3 (dispatch and blocker) | — |
| `src/server/forge/*` | S3 (callers and primitives), S4 (PR wait port), S5 (move) | — |

S5 starts only after hearsay-tools/squawk#4469 merges: `features/automations/` then exists, and
S3 has moved the GitHub primitives it imports out of `src/server/forge/`.

## Slice details

### S1 — Forge registry and `registerForge` (hearsay-tools/squawk#4471)
- **Registry (`src/core/forge-registry.ts`):** a keyed registry through `core/registry.ts`
  (`createKeyedRegistry`), keyed by `id`, read in registration order. Move `parseRemote` from
  `server/forge/index.ts` here. Add `forgeForRemote(remote)`, `forgeKindOfRemote` and
  `forgeWebRoot` over the registry. A `matchRemote` that throws logs one warning and counts as no
  match.
- **API (`src/plugin/api.ts`, `src/plugin/index.ts`, `src/plugin/cli.ts`):** `registerForge`
  with a `KeyedTable` staging entry and a shape check for each required member. Export
  `ForgeDefinition` and its types from the plugin kit. Add `PluginContributions.forges` and its
  `CONTRIBUTION_LABELS` row (`forges`).
- **Boot (`src/boot.ts`, `src/core-registries.testkit.ts`):** seal the forge registry with the
  others; the core testkit seals it empty. `boot.test.ts` keeps `boot.ts` the only sealer.
- **Bridge (`src/built-in-forges.ts`, deleted in S5):** registers the GitHub driver as a forge
  definition with `matchRemote: host === 'github.com'`. Its `open({ repoRoot, remote })` wraps
  `createGithubDriver`. Required members that S3 and S4 split out (`createPullRequest`,
  `readPullRequest`, `pullRequestComments`) wrap the current driver.
- **Contract:** `forgeInfoSchema.kind` and `projectListEntrySchema.forge` become
  `z.string().min(1)`. Contract tests pin the `github.com` payloads byte for byte.
- **Core:** `workspace/projects.ts` reads `core/forge-registry.ts`; delete its baseline entry.
- **Verification:** `npm run typecheck`, `npm run lint`, registry tests (seal, duplicate, shape,
  match order, throwing matcher), `plugin/api.test.ts`, `plugin/cli.test.ts`, `boot.test.ts`,
  health and project list contract tests.

### S2 — PR URL and identity widening (hearsay-tools/squawk#4472)
- **Contract:** `runPullRequestSchema.url` and `ciPrUrlSchema` accept `/pull/N` and `/pulls/N`
  on any HTTPS host (the run record keeps `http` for saved records). `archivePullRequestIdentitySchema`
  adds `host?: string`.
- **Runs:** one shared parser in `runs/pull-requests.ts` replaces `githubIdentity` and the
  `/pull/` regexes in `run-references.ts`, `task-refs.ts`, `task-markers.ts` and
  `server/completion-actions.ts`. `pullRequestKey` prefixes the host for hosts other than
  `github.com`.
- **Builders:** `runs/event-log.ts:111`, `runs/record-write-rules.ts:160` and
  `runs/run-archive.ts:180` keep their `github.com` output in S2; S3 routes them through the
  forge's `pullRequestUrl`.
- **Verification:** contract tests for both shapes, the GitLab refusal and the number refine;
  saved-record fixtures written before the change; `pull-requests.test.ts`,
  `run-archive*.test.ts`, `run-references*.test.ts`.

### S3 — Draft-PR split and dispatch (hearsay-tools/squawk#4473)
- **Draft PR (`src/server/forge/draft-pr.ts` → a forge-neutral module in `src/server/`):**
  autosave, push, title and body stay; the forge's `createPullRequest` replaces `gh pr create`;
  the returned URL must pass the forge's `parsePullRequestUrl`.
- **Callers:** every `resolveForgeRoot`/`resolveForge` caller (the 11 files in the issue) uses
  `forgeForRemote` and the project client from the definition's `open`. Routes answer `{ available: false, reason }` for a missing optional method.
  `ServerPluginContext.resolveProjectForge` returns the matched definition's port.
- **Archive-on-merge (`src/server/archive-on-merge.ts`, `src/server/start-server.ts`):** group
  identities by host; one batch per forge; a forge-neutral rate-limit error.
- **Completion actions:** the decision 5 blocker when `mergePR` or `readyPR` is missing.
- **Builders:** the `runs/` URL builders and the archive blocker link
  (`runs/run-archive.ts:180`) use the forge that matches the PR identity's host (spec § URLs of a
  PR on another host).
- **PR state (`server/github-routes.ts:141`):** a project client without `refStatus` gets PR
  statuses built from `readPullRequest`, at most `GH_REF_STATUS_MAX` per request; issue statuses
  answer unknown.
- **Cockpit (`packages/web/src/components/app-shell-container.tsx`):** GitHub nav and route
  only when `activeProject.forge === 'github'`; update its unit test.
- **Primitives:** move the request gate, the repo-handle helpers that automations uses, and
  remote parsing out of `src/server/forge/` (the gate and repo-handle helpers to a
  `server/github-*` module or `core/`, next to `core/github-request-limits.ts`). Update the
  automations imports, or the `features/automations/` imports if hearsay-tools/squawk#4469 has
  merged.
- **Verification:** a fake forge testkit (`forge-fixture.testkit.ts`) drives draft PR, routes,
  archive-on-merge and the blocker; existing GitHub route, draft-PR and archive tests unchanged.

### S4 — PR waits through the forge (hearsay-tools/squawk#4474)
- **Port:** define `PrWaitPort` (`resolve`, `readPullRequest`, optional `readChecks`,
  `watchChecks`, `workflowRuns`, `mergeProgress`) in core. The GitHub forge provides it from
  `GithubCiClient`.
- **Scheduler:** `ci-wait/supervisor.ts`, `progress.ts`, `resource-pool.ts` and `resources.ts`
  keep deadlines, the queued-check clock and progress, and choose the port by the wait URL's
  forge. `until: "merge"` without `mergeProgress` polls `readPullRequest`.
- **Registration (`ci-wait/pr-wait-kind.ts`):** decision 4 refusals with `unsupported_host`.
- **Layers:** the ci-wait modules that no longer import GitHub code become `core` in
  `lint/layers.json`; delete the five `workflows/run.ts` and `workflows/run/compose.ts` baseline
  entries.
- **Verification:** `supervisor*.test.ts`, `pr-wait-kind` and wait parity suites unchanged; new
  fake-forge merge wait and refusal tests; `npm run lint`.

### S5 — GitHub into `features/github/` (hearsay-tools/squawk#4475)
- Move `src/server/forge/*`, `ci-wait/github.ts`, `ci-wait/merge-progress.ts`,
  `merge-observations.ts` and the GitHub branch ref status into `src/features/github/`, with
  their tests. Follow [packages.md § Moving a source file](../../docs/areas/packages.md#moving-a-source-file).
- Add `src/features/github/index.ts` (`registerForge` only); delete `src/built-in-forges.ts`.
- Remove `feature:forge` and `feature:merge-observations` from `lint/layers.json`; update
  `lint/owner-policies.ts:259`, lint tests and testkits that name the old paths.
- **Verification:** `npm run lint` (`cez/bundled-feature-import`), `npm run typecheck`,
  `npm run build && npm run check:pack`, unit and parity suites.

### S6 — Acceptance and close-out (hearsay-tools/squawk#4476)
- A plain-JS forge fixture under `src/plugin/__fixtures__/` loaded from `<config>/plugins/` in a
  test: custom host, `/pulls/N`, in-memory PRs. Prove draft PR, state, comments,
  archive-on-merge and a merge wait.
- `features/github/` absent-folder test (pattern: `workflows/absent-jobs-feature.test.ts`).
- One live task on a `github.com` project: draft PR, checks wait, archive-on-merge. Record the
  result in the spec.
- Final Squeal counts on `main` for the spec's nine baseline paths (by their new paths), ADR
  0074, `docs/areas/github.md`, `docs/plugins.md`, the roadmap; spec `Status: done`; delete this
  file; close hearsay-tools/squawk#4425.

## Structural checks by slice exit

1. **Baseline count:** 75 after S1, 70 after S4 (`layer-import.baseline.json`).
2. **One sealer:** `boot.test.ts` (S1 on).
3. **Saved data:** the saved-record fixtures pass (S2 on).
4. **No GitHub-only dispatch:** no non-test file calls `resolveForgeRoot` or `resolveForge`
   (S3 on).
5. **Zero outside imports:** `cez/bundled-feature-import` (S5 on).
6. **Tarball:** `npm run check:pack` ships `dist/features/github/index.js` (S5 on).
