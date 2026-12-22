# Local forge read store with background refresh
Status: done

Spec and plan for epic hearsay-tools/squawk#5553, approved by the owner on 2026-12-18 (task `be30a600`). Extends [ADR 0026](../../docs/adr/0026-read-forge-state-in-bounded-shared-batches.md), [ADR 0045](../../docs/adr/0045-cache-transcript-facts-as-rebuildable-projections.md), [ADR 0074](../../docs/adr/0074-put-the-git-forge-behind-the-plugin-api.md), and [ADR 0077](../../docs/adr/0077-run-remote-tasks-on-full-squawk-servers-behind-a-gateway.md); recorded in ADR 0086 at closeout.

## Goal

Every cockpit GitHub view currently blocks on synchronous `gh` CLI subprocesses against 13 fragmented in-memory `Map` caches that start cold after every server restart or 60-second TTL. Most read paths lack singleflight coalescing, interactive UI reads bypass `githubRequestGate`, and the browser compensates with 317 lines of `sessionStorage` status memory (`packages/web/src/api/reference-status-memory.ts`) and 7-key refresh choreography (`packages/web/src/routes/github/use-github-refresh.ts`).

This epic makes a server-side rebuildable SQLite cache (`<home.cache>/forge-cache.db`) the immediate read source for cockpit PR and issue views. Opening a list, issue, PR, thread, or diff returns the last stored answer at once with optional `sync` metadata (`status`, `syncedAt`, `error`, `retryAfter`, `pollAfterMs`) and triggers at most one background refresh through a prioritized `GithubRequestGate`. Safety-critical reads (`merge_pr` cards, merge submission, `CompletionActionCoordinator`, `StandingPrWatcher`, and automation `requireCurrentLabels`) stay live against GitHub and write fresh results or invalidations through to the store.

## Out of scope

- Full normalized GitHub entity mirror or `UPDATED_AT` delta sync: gated behind Phase 1–2 `gh` spawn telemetry as a separate future epic (check runs, lazy `mergeable`, and `review-requested:@me` do not bump `updatedAt`, so deriving sidebar filters locally would silently show stale data).
- Moving GitHub views into a Step-6 plugin screen (`packages/cezar/src/features/github/screen-src/`): tracked in the [plugin core roadmap](2026-11-18-plugin-core-roadmap.md#step-6-cockpit-slots); that epic can consume this SWR contract directly.
- Adding GitHub write mutations (comments, issue edits, closing issues, creating issues) to the cockpit.
- Storing cached forge payloads inside `runs.db` or inside tracked/project `.ai/squawk/` trees.
- Introducing a WebSocket-only push channel for forge refreshes (incompatible with remote `/h/<hostId>` hosts under ADR 0077).

## Done when

- Outcome: Reopening `/github`, `/github/prs`, `/github/issues/:n`, `/github/prs/:n`, `/tasks/:id/pr/:n`, or `/github/prs/:n/changes` (including after a server restart) renders stored data immediately with a calm updating control while refreshing in the background; rate limits and GitHub outages keep stored data visible with a non-destructive stale banner; `GET /workspace/runs-index` ships warm reference chips on boot; `reference-status-memory.ts` is retired and `use-github-refresh.ts` is simplified.
- Proof: All Phase 1 (hearsay-tools/squawk#5554 through hearsay-tools/squawk#5557) and Phase 2 (S2.1–S2.4) child issues are closed, this spec is `Status: done`, `docs/adr/0086-persist-forge-reads-as-swr-sqlite-cache.md` is merged, all four Phase 1 executable structural checks pass on integrated `main`, Phase 2 UI changes include browser visual QA screenshots, and `packages/web/e2e/github-local-store.e2e.ts` passes locally and over `/h/<hostId>`.
- Failure: Deleting or corrupting `forge-cache.db` rebuilds cleanly without throwing; a read-only `home.cache` degrades to in-memory SWR; two `githubContext` keys never share cached rows; auth or 404 failures evict persisted rows for that context; `merge_pr` cards, merge submit, standing PR watches, and automation `requireCurrentLabels` never trust stale cached answers; `GithubMergeBox` keeps Merge disabled while merge state is `refreshing` or `stale`.

## Evidence

Verified on `origin/main` at `8e1ae611508933d67600c4b9dbb0220be570c67f` (2026-12-18):

- **Fragmented in-memory caches (13+ maps, zero disk persistence):**
  - `packages/cezar/src/features/github/github-list.ts`: `listCache` (60 s TTL, max 50, no singleflight).
  - `packages/cezar/src/features/github/github-comments.ts`: `commentsCache` (60 s, max 50, no singleflight), `itemCache` (60 s, max 50, no singleflight), `commentCountsCache` (60 s, max 500, no singleflight).
  - `packages/cezar/src/features/github/github-checks.ts`: `checksCache` (60 s, max 500, no singleflight); line 162 spawns `gh repo view` on every cache miss instead of calling `resolveRepoHandleStrict`.
  - `packages/cezar/src/features/github/github-pr-diff.ts`: `prDiffCache` (60 s, max 50, no singleflight); lines 44–46 spawn `gh pr view --json headRefOid` on every call even when the diff is cached.
  - `packages/cezar/src/features/github/github-ref-status.ts`: `refStatusCache` (60 s / 10 min / 24 h, max 500, has `refStatusFlights` singleflight).
  - `packages/cezar/src/features/github/github-mutations.ts`: `mergeStateCache` (15 s, unbounded, no read singleflight), `prNodeIdCache`.
  - `packages/cezar/src/features/github/merge-observations.ts`: `mergedPullRequestObservations` (max 1,000, immutable `MERGED` only).
  - `packages/cezar/src/features/github/github-branch-forge.ts`: `headTables` / `commitTables` / `openListings` (60 s, singleflight).
  - `packages/cezar/src/server/forge-pr-states.ts`: generic non-GitHub PR state map (60 s / 10 min / 24 h, max 500).
- **Request gate bypass:** `packages/cezar/src/core/github-request-gate.ts` (`GITHUB_REQUEST_LIMIT = 4`, 60 s–15 min exponential pause) wraps pollers and GraphQL merge-queue mutations, while interactive UI reads in `features/github/` bypass it completely.
- **Client workarounds for ephemeral server caches:**
  - `packages/web/src/api/reference-status-memory.ts` (317 lines): `sessionStorage` status/conflict memory preventing task chips from blanking across re-keys or outages.
  - `packages/web/src/routes/github/use-github-refresh.ts` (99 lines): 7-key manual React Query invalidation and `openThreadRef` busting.
  - `packages/web/src/routes/github/use-github-filter-model.ts`: eagerly fires two uncached `gh search prs` requests (`REVIEW_QUERY`, `FAILING_QUERY`) on sidebar mount.
- **Clean seams & layer rules:**
  - `packages/cezar/src/lint/layers.json` places `server/` in `shell`, `core/` in `core`, and `features/github/` in `feature:github`. Placing `forge-cache-store.ts` and `forge-cache-client.ts` in `packages/cezar/src/server/` keeps `core` small and adds zero `feature:github` coupling.
  - `packages/cezar/src/home/home.ts` exposes `home.cache` (automatically sandboxed by `Home.sandbox()`).
  - `node .ai/skills/auto-merge/check.mjs --paths ...` returned `NO OWNER APPROVAL NEEDED` across all 21 planned files.

## Decisions

### Owner-approved decisions (2026-12-18)

1. **Two-phase SWR SQLite cache (not a normalized mirror):** Ship Phase 1 (gate priority + driver singleflight + rebuildable SQLite store + `ForgeProjectClient` SWR decorator) and Phase 2 (contract `sync` metadata + cockpit updating controls + client cleanup + ADR/E2E). Defer `UPDATED_AT` delta sync to a future Phase 3 gated on measured Phase 1–2 `gh` spawn telemetry.
2. **Campaign controls:** Auto-merge eligible non-UI PRs after clean pre-PR review and CI (`auto-merge` skill); owner merges UI (`needs-qa`) or ineligible PRs; workers inherit default runner/model/effort, up to 4 live workers.

### Architecture and contract design

1. **Priority request gate (`core/github-request-gate.ts`):**
   - `GithubAdmission` gains `priority?: 'interactive' | 'background'` (default `'background'`).
   - `RequestPermits` maintains two FIFO queues (`interactive`, `background`). Released permits transfer to the oldest `interactive` waiter first, then `background`. Aborting removes only that waiter from its queue without leaking permits.
   - Rate-limit pause (`pausedUntil()`, 60 s–15 min exponential backoff) remains shared across all callers. Interactive callers pass `whenPaused: 'throw'` so cached routes never block behind a multi-minute pause.
2. **Storage (`server/forge-cache-store.ts`):**
   - Single SQLite database at `join(home.cache, 'forge-cache.db')` using `node:sqlite` (`DatabaseSync`, WAL mode, `PRAGMA busy_timeout = 50`, `PRAGMA user_version = 1`, file mode `0600`).
   - Table `forge_cache_entries STRICT`:
     - `context_key TEXT NOT NULL`
     - `forge_id TEXT NOT NULL`
     - `method TEXT NOT NULL`
     - `args_key TEXT NOT NULL`
     - `payload_json TEXT NOT NULL`
     - `synced_at INTEGER NOT NULL` (epoch ms)
     - `last_error TEXT` (nullable)
     - `retry_after INTEGER` (nullable epoch ms)
     - `byte_size INTEGER NOT NULL`
     - `accessed_at INTEGER NOT NULL`
     - `PRIMARY KEY (context_key, forge_id, method, args_key)`
   - Bounds: max 2,000 rows and max 32 MiB total `byte_size`, enforced by deleting oldest `accessed_at` rows after writes. Single entry over 4 MiB is not persisted (served from memory only).
   - Eviction helpers: `evictContext(contextKey)` (auth revoked / repo 404 / context reset) and `evictPrefix(contextKey, forgeId, method)` (post-mutation invalidation).
   - Rebuildability (ADR 0045): missing, deleted, or corrupt DB files are unlinked (with `-wal`/`-shm`) and recreated cleanly; a read-only `home.cache` or open failure logs once and degrades to an in-memory `Map` with the same bounds.
3. **Context keying (`core/forge-registry.ts`, `features/github/`):**
   - Every persistent row key always includes the matched repository (`forge.id`, `remote.host`, `remote.owner`, `remote.repo`) and checkout `repoRoot`, plus an optional forge-supplied `cacheContextKey?(): { key: string; persistOnDisk: boolean }` on `ForgeProjectClientOptional`.
   - `features/github/` implements `cacheContextKey()` by combining `[repoRoot, remote.host, remote.owner, remote.repo, GH_HOST, GH_CONFIG_DIR, authFingerprint]`. Every in-memory GitHub driver cache (`listCache`, `itemCache`, `commentsCache`, `commentCountsCache`, `checksCache`, `refStatusCache`, `prDiffCache`, `mergeStateCache`) must also key by this full remote + `authFingerprint` context (never bare `[repoRoot, GH_HOST, GH_CONFIG_DIR]`) so switching accounts or changing `origin` without restarting can never serve a prior context's warm in-memory entry or persist it under the new context key.
   - `authFingerprint` is derived locally without spawning `gh`:
     1. When `GH_TOKEN` or `GITHUB_TOKEN` is set in the environment: `env:` plus the first 16 hex chars of `SHA-256` of the token value (the secret itself is never stored or logged).
     2. Otherwise, read `<GH_CONFIG_DIR || XDG_CONFIG_HOME/gh || ~/.config/gh>/hosts.yml` for the target host (`GH_HOST || 'github.com'`) and extract the active `user` (plus a 16-hex `SHA-256` digest of `oauth_token` when present): `hosts:<user>:<digest>`.
     3. When neither an env token nor a readable `hosts.yml` active user exists (unknown local auth identity): return `persistOnDisk: false` so the store fails closed for disk reads and falls back to process-local memory until an in-process `viewerLogin` resolves (never serving pre-restart disk rows for an unverified account).
   - For non-GitHub forges without `cacheContextKey()`, `CachedForgeClient` defaults to `key = JSON.stringify([forge.id, repoRoot, remote.host, remote.owner, remote.repo])` with `persistOnDisk: true`.
   - For `@me`-scoped searches (`searchItems`), include the resolved viewer login in `argsKey` when known so viewer-scoped search rows remain segregated even inside one session.
4. **SWR decorator (`server/forge-cache-client.ts`), phased activation, and safety boundary:**
   - Wraps `ForgeProjectClient` for cockpit read surfaces (`list`, `item`, `pullRequestComments`, `issueComments`, `commentCounts`, `checks`, `searchItems`, `refStatus`, `prDiff`, `prFacts`, `cardThreads`, and `prMergeState` preview).
   - **Phased activation so every intermediate `main` stays honest at shipped defaults:**
     - **In Phase 1 (S1.4):** `forge-routes.ts` runs `CachedForgeClient` in **fresh-TTL disk-backed write-through mode** by default (serving warm disk/memory hits only within their normal TTL and awaiting live refresh on expiry; never serving stale data to a client that does not yet poll `sync.pollAfterMs` or guard `GithubMergeBox`). `GET /workspace/runs-index` reads warm `cachedRefStatuses` from disk immediately on boot. `CachedForgeClient` implements full SWR background refresh behind an explicit per-call/route `swr: boolean` mode (verified in S1.4's HTTP convergence structural check via `X-Squawk-Forge-Sync` header on an explicit test/opt-in path) while `prMergeState` stays strictly live-only during Phase 1.
     - **In Phase 2 (S2.1 + S2.2):** S2.1 exposes the typed `sync` field in `packages/contract/src/github.ts` while keeping default routes in fresh-TTL mode. S2.2 enables SWR background refresh by default across cockpit read routes (including `prMergeState` preview) **in the same PR** that adds client `sync.pollAfterMs` polling, updating indicators, non-destructive stale/rate-limit banners, and `GithubMergeBox` Merge disabling whenever `sync.status !== 'fresh'`.
   - **SWR semantics (active under `swr: true` in S1.4 tests and by default from S2.2 onward):**
     - Cooldown: `SWR_COOLDOWN_MS = 20_000` (20 s). Warm hit `< 20 s` returns stored payload with `sync.status = 'fresh'` and zero upstream calls. Warm hit `>= 20 s` returns stored payload immediately with `sync.status = 'refreshing'` and `pollAfterMs: 1_500`, and starts at most one singleflight background refresh per `(contextKey, forgeId, method, argsKey)`.
     - **Upstream bypass on refresh and persistent miss:** Every background SWR refresh and cold persistent miss invokes the underlying forge driver with `refresh: true` (adding optional `{ refresh?: boolean }` to `checks` and `refStatus` alongside `list`, `item`, `comments`, `commentCounts`, `prDiff`, and `prMergeState`) so the refresh bypasses the driver's 60 s in-memory caches (`listCache`, `itemCache`, `commentsCache`, `commentCountsCache`, `checksCache`, `refStatusCache`, `prDiffCache`) and genuinely reaches GitHub rather than re-stamping a stale in-memory entry as `fresh`.
     - Cold miss (no stored row) or explicit `refresh: true`: runs upstream read synchronously (coalesced with any in-flight refresh for the same key, bypassing driver in-memory caches), stores the new payload on success, and returns `sync.status = 'fresh'`.
     - Background refresh error or active `githubRequestGate.pausedUntil()`: preserves the last good `payload_json`, updates `last_error` / `retry_after`, and answers `available: true` with `sync.status = 'stale'` (or `'rate-limited'` with ISO `retryAfter`) until the next successful refresh.
     - Auth or 404 errors (`401`, plain `403` access denial, `gh auth login` required, `404` repo not found): calls `evictContext(contextKey)` (or drops the specific item on single-item 404) so private data does not persist after revoked access.
   - **Hard safety boundary:** `merge_pr` card checks (`card-routes.ts` / `features/pull-requests/merge-pr-card.ts`), `POST /github/prs/:number/merge`, `CompletionActionCoordinator` (`start-server.ts`), `StandingPrWatcher`, and automation `requireCurrentLabels` always read the unwrapped live forge client (`resolveLiveProjectForge`) and write fresh observations or invalidations (`branchPushed`, `mergePR`, `readyPR`, `enqueuePR`, `enableAutoMerge`, `createDraftPr`) through to `ForgeCacheStore`.
   - **Warm `runs-index` chips (status and conflicts):** Stored `refStatus` rows in `ForgeCacheStore` preserve the full `conflicts` array, and `GET /github/ref-status` serves stored `conflicts` on both fresh hits and stale/rate-limited fallbacks. `cachedRefStatuses` reads persisted `refStatus` rows (including `conflicts`) from `ForgeCacheStore` synchronously on boot (never spawning `gh`) only when `persistOnDisk` is `true` for the current `contextKey`. In S2.1, `ForgeRefStatuses` and `referenceStatusesByProjectSchema` (`packages/contract/src/runs.ts`) add optional `conflicts?: number[]` so `GET /workspace/runs-index` restores both last-known status and conflict marks after a restart even while GitHub is offline (before S2.3 retires `reference-status-memory.ts`).
5. **Additive wire contract (`packages/contract/src/github.ts`, S2.1):**
   - Add shared `forgeSyncStateSchema`:
     ```ts
     export const forgeSyncStateSchema = z.object({
       status: z.enum(['fresh', 'refreshing', 'stale', 'rate-limited']),
       syncedAt: z.string().optional(),
       error: z.string().optional(),
       retryAfter: z.string().optional(),
       pollAfterMs: z.number().int().positive().optional(),
     });
     ```
   - Attach optional `sync: forgeSyncStateSchema.optional()` to forge read response schemas (`githubDataSchema`, `githubItemResponseSchema`, `githubCommentsDataSchema`, `githubChecksDataSchema`, `githubCommentCountsDataSchema`, `githubSearchDataSchema`, `githubRefStatusDataSchema`, `githubPrMergeStateResponseSchema`, `githubPrChangesResponseSchema`).
6. **Cockpit UI behavior (S2.2–S2.3):**
   - Queries poll their local read endpoint at `sync.pollAfterMs` only while `sync?.status === 'refreshing'`, stopping immediately when `status` settles (`fresh`, `stale`, or `rate-limited`). No WebSocket dependency, so `/h/<hostId>` remote hosts work identically.
   - Masthead (`github-masthead.tsx`) and item header (`github-item-detail.tsx`) display a calm updating cue while `sync.status === 'refreshing'` alongside `Synced <RelativeTime>`.
   - Stale or rate-limited responses render a compact non-destructive banner over cached rows with the reason (or retry time) and a Retry button.
   - `GithubMergeBox` (`github-merge-box.tsx`) displays stored merge state immediately while `refreshing` or `stale`, but keeps the Merge button disabled until `sync.status === 'fresh'` confirms live eligibility.
   - Retire `packages/web/src/api/reference-status-memory.ts` (`sessionStorage` fallback), simplify `use-github-refresh.ts`, and serve sidebar qualifier queries (`REVIEW_QUERY`, `FAILING_QUERY`) from the SWR cache. Keep `useExactGithubItem` for deep links to closed/merged items outside the open list (now instant on revisit from disk).

## Plan

Deliver in two phases across eight ordered, independently landable slices. `main` stays green and usable at shipped defaults after every slice.

### Phase 1 — Server foundations (priority gate, singleflight, SQLite SWR store)

**Phase 1 exit on integrated `main`:** S1.1–S1.4 merged; all four executable structural checks pass on `main`; existing server forge and GitHub test suites pass with zero baseline growth.

| Slice | Child issue | Type | Scope & expected regions | Depends on | Key proof |
| --- | --- | --- | --- | --- | --- |
| S1.1 | hearsay-tools/squawk#5554 | Feature | Add `priority: 'interactive' \| 'background'` lane to `RequestPermits` / `GithubRequestGate` (`packages/cezar/src/core/github-request-gate.ts`, `github-request-gate.test.ts`). | — | Unit tests prove interactive preemption, per-lane FIFO, abort cleanup, and shared pause. |
| S1.2 | hearsay-tools/squawk#5555 | Feature | Add singleflight coalescing to `list`, `item`, `comments`, `commentCounts`, `checks`, `prDiff`, `mergeState`; key all GitHub driver in-memory caches by full `(repoRoot, remote, GH_HOST, GH_CONFIG_DIR, authFingerprint)` context and support `{ refresh?: boolean }` bypass on `checks` and `refStatus` as well as existing refreshable methods; replace `gh repo view` in `github-checks.ts` with `resolveRepoHandleStrict`; skip `gh pr view headRefOid` on fresh `prDiff` hits; route interactive reads through `githubRequestGate` (`priority: 'interactive'`, `whenPaused: 'throw'`); add in-process `gh` spawn/hit counters (`packages/cezar/src/features/github/`). | S1.1 | Tests prove concurrent misses spawn 1 `gh` command, fresh `prDiff` spawns 0 `gh` calls, paused gate fails fast with `ForgeRateLimitedError`, and warming `itemCache`/`commentsCache` then switching account/remote without restarting leaks zero entries. |
| S1.3 | hearsay-tools/squawk#5556 | Feature | Implement rebuildable SQLite `ForgeCacheStore` at `<home.cache>/forge-cache.db` (WAL, `0600`, LRU row/byte caps, `evictContext`/`evictPrefix`, corrupt-DB rebuild, read-only home fallback) (`packages/cezar/src/server/forge-cache-store.ts`, `forge-cache-store.test.ts`). | — *(parallel with S1.1/S1.2)* | Unit tests prove restart persistence, context isolation, LRU eviction, auth/404 eviction, corrupt recovery, and read-only home fallback. |
| S1.4 | hearsay-tools/squawk#5557 | Feature | Add optional `cacheContextKey?()` on `ForgeProjectClient` (`core/forge-registry.ts`, `features/github/github-forge.ts`, including matched remote + local auth fingerprint with fail-closed `persistOnDisk: false` when identity is unknown); implement `CachedForgeClient` SWR decorator (`server/forge-cache-client.ts`) and wire into `project-forge.ts`, `forge-routes.ts`, `workspace-routes.ts`, `server.ts`, `start-server.ts` in fresh-TTL disk write-through mode (with `prMergeState` live-only in Phase 1 and `swr: true` + `X-Squawk-Forge-Sync` observable convergence tested directly); keep safety-critical callers live with write-through/invalidation; add all 4 Phase 1 executable structural checks. | S1.2, S1.3 | Integration tests + all 4 structural checks pass on integrated `main` without exposing stale merge state before S2.2. |

### Phase 2 — Contract sync metadata, cockpit updating controls, client cleanup, and ADR

*Phase 2 child issues are drafted and filed after Phase 1 exit is verified on `main`.*

**Phase 2 exit on integrated `main`:** S2.1–S2.4 merged; all four structural checks re-verified on `main`; visual QA screenshots attached for S2.2; `github-local-store.e2e.ts` passes locally and over `/h/<hostId>`; ADR 0086 merged; spec marked `Status: done`; `gh` spawn telemetry recorded on Epic hearsay-tools/squawk#5553.

| Slice | Child issue | Type | Scope & expected regions | Depends on | Key proof |
| --- | --- | --- | --- | --- | --- |
| S2.1 | *(filed at Phase 2)* | Feature | Add `forgeSyncStateSchema` and optional `sync` field to forge read contracts (`packages/contract/src/github.ts`, `packages/api-client`, `packages/cezar/src/server/forge-routes.ts`, `forge-cache-client.ts`) and optional `conflicts?: number[]` to `referenceStatusesByProjectSchema` (`packages/contract/src/runs.ts`) / `ForgeRefStatuses` so `GET /workspace/runs-index` carries persisted PR conflict marks alongside status; replace S1.4's internal header check with typed `sync` responses (keeping default routes in fresh-TTL mode until S2.2 ships client safeguards). Return `available: true` + `sync.status: 'stale' \| 'rate-limited'` when stored data exists under SWR refresh failure. | Phase 1 exit | Contract + route tests prove additive wire shape, `runs-index` conflict propagation, stale-on-error preservation, and `retryAfter`. |
| S2.2 | *(filed at Phase 2)* | Feature (`needs-qa`) | Enable default SWR background refresh on cockpit read routes (including `prMergeState` preview) together with `sync.pollAfterMs` polling while `refreshing`, calm updating indicators in `github-masthead.tsx` and `github-item-detail.tsx`, non-destructive stale/rate-limit banners, and `GithubMergeBox` disabling Merge until `sync.status === 'fresh'` (`packages/cezar/src/server/forge-routes.ts`, `packages/web/src/api/queries-github.ts`, `routes/github/`, `components/github-{item-detail,merge-box}.tsx`, `routes/task-github/`). | S2.1 | Unit tests + browser screenshots (light/dark, desktop/mobile, refreshing/stale/rate-limited, Merge disabled while refreshing/stale). |
| S2.3 | *(filed at Phase 2)* | Cleanup + Feature | Retire `packages/web/src/api/reference-status-memory.ts`, simplify `use-github-refresh.ts`, make sidebar qualifier filters SWR-backed, and add `packages/web/e2e/github-local-store.e2e.ts` covering restart persistence, updating transition, outage banner, and `/h/<hostId>` finite HTTP. | S2.2 | Net web LOC reduction; existing GitHub/chip tests + `github-local-store.e2e.ts` green. |
| S2.4 | *(filed at Phase 2)* | Docs / ADR (`skip-qa`) | Write `docs/adr/0086-persist-forge-reads-as-swr-sqlite-cache.md`, mark this spec `Status: done`, and record Phase 1–2 `gh` spawn/latency measurements on hearsay-tools/squawk#5553 to decide whether Phase 3 delta sync is needed. | S2.3 | ADR merged, spec `Status: done`, telemetry posted. |

## Structural checks

Introduced in Phase 1 (S1.4) and run on integrated `main` at every phase exit (known-gap list: empty by S1.4 exit):

1. **Safety-bypass guard (`packages/cezar/src/server/forge-cache-safety.test.ts`):** Verifies `merge_pr` card readiness, `POST /github/prs/:number/merge`, `CompletionActionCoordinator`, `StandingPrWatcher`, and automation `requireCurrentLabels` never accept a stale `ForgeCacheStore` entry and always invoke the live client.
2. **Context isolation and private-data eviction (`packages/cezar/src/server/forge-cache-store.test.ts`, `forge-cache-client.test.ts`, and `features/github/` cache tests):** Verifies distinct `contextKey` values (different `repoRoot`, changed `origin` remote, different `GH_HOST`/`GH_CONFIG_DIR`, or switched account/token in the same `GH_CONFIG_DIR`—including live in-process switches without restarting across `itemCache`, `commentsCache`, and other driver maps) never read each other's cached rows or persist a prior context's entry under a new context, unknown local auth identity fails closed (`persistOnDisk: false`), and auth or repo-404 errors evict persisted rows for that context.
3. **Rebuildability and read-only home (`packages/cezar/src/server/forge-cache-store.test.ts`):** Verifies deleting or corrupting `forge-cache.db` recovers cleanly without throwing, and a read-only `home.cache` degrades to in-memory SWR.
4. **Remote-host HTTP-only convergence (`packages/cezar/src/server/forge-cache-client.test.ts` in Phase 1; extended to `packages/web/e2e/github-local-store.e2e.ts` in Phase 2):** Verifies `refreshing → fresh` convergence requires zero WebSockets and passes cleanly through plain HTTP (exercising `CachedForgeClient` with `swr: true` + observable `X-Squawk-Forge-Sync` state in Phase 1, promoted to typed contract `sync` in S2.1, and verified end-to-end through `/api/v1/hosts/:id/...` in S2.3).

## Case tables

### Gate priority and rate-limit cases

| Case | Trigger | Behavior at shipped defaults |
| --- | --- | --- |
| All 4 permits busy; background then interactive waiters queued | Permit released | Oldest `'interactive'` waiter acquires the permit before any `'background'` waiter; FIFO holds within each lane. |
| Queued interactive waiter aborted via `AbortSignal` | HTTP client disconnects | Waiter removes itself from interactive queue, rejects with abort reason, leaks zero permits. |
| Rate-limit reply on any lane | `gh` stderr matches `rate limit` or `429` | Gate pauses all lanes (60 s doubling to 15 min). Background pollers wait or throw per option; interactive SWR reads pass `whenPaused: 'throw'` and serve cached data with `sync.status: 'rate-limited'` + `retryAfter`. |

### ForgeCacheStore persistence, eviction, and recovery cases

| Case | Trigger | Behavior at shipped defaults |
| --- | --- | --- |
| Normal write and server restart | Process restarts | Next open reads persisted rows from `<home.cache>/forge-cache.db` (mode `0600`); `runs-index` ships warm `referenceStatuses` immediately. |
| Two checkouts or `GH_HOST`/`GH_CONFIG_DIR` accounts for same `owner/repo` | Reads from both contexts | Distinct `contextKey` values isolate every row and eviction; zero cross-account reads. |
| `origin` remote changed on the same `repoRoot` (`git remote set-url origin`) | Restart or read after remote change | Matched `(host, owner, repo)` in `contextKey` changes immediately; previous repo's persisted rows are never served. |
| Account or token switched inside the same `GH_CONFIG_DIR` (`gh auth switch` or new `GH_TOKEN`) | Restart or read after switch | `authFingerprint` in `contextKey` changes immediately; previous account's private rows are never served. |
| Unknown local `gh` auth identity (no env token, unreadable or user-less `hosts.yml`) | Boot or read | `cacheContextKey()` returns `persistOnDisk: false`; store fails closed for disk reads and uses process-local memory only. |
| Store exceeds 2,000 rows or 32 MiB | New write | Oldest `accessed_at` rows delete until within both bounds; single payload > 4 MiB skips disk write. |
| Auth failure (`401`, access `403`, `gh auth login`) or repo `404` | Background or foreground pull | `evictContext(contextKey)` deletes persisted rows for that context so private repo text does not linger on disk. |
| `forge-cache.db` deleted or corrupted on disk | Store open or read | Unlinks damaged DB/`-wal`/`-shm`, recreates empty schema, returns cache miss without throwing. |
| Read-only `home.cache` directory | Boot or write | Logs warning once and degrades to bounded in-memory `Map` with identical SWR semantics. |

### SWR decorator and safety-bypass cases

| Case | Trigger | Behavior at shipped defaults |
| --- | --- | --- |
| Cold store (first open of list, item, thread, or diff) | `GET /github*` with no stored row | Awaits first interactive pull (singleflight), persists row, returns `sync.status: 'fresh'`. |
| Warm hit within cooldown (`< 20 s`) | Tab switch or quick reopen | Returns stored JSON immediately (`sync.status: 'fresh'`), spawns 0 `gh` processes. |
| Warm hit past cooldown (`>= 20 s`) | Open list, issue, PR, thread, or diff | Returns stored JSON immediately (`sync.status: 'refreshing'`, `pollAfterMs: 1500`), starts 1 singleflight background refresh. |
| Concurrent requests while background refresh is in flight | Second tab or poll tick | Returns stored JSON with `sync.status: 'refreshing'`; joins existing flight without spawning another `gh` process. |
| Explicit Refresh (`refresh=1`) | User clicks Refresh | Bypasses cooldown, awaits live refresh (coalesced with any in-flight refresh), persists and returns `sync.status: 'fresh'`. |
| Background refresh fails (network error / 503 / timeout) | Upstream transient failure | Keeps last good `payload_json`, records `last_error`, returns `available: true` with `sync.status: 'stale'` and `error`. |
| Local mutation (`createDraftPr`, `branchPushed`, `mergePR`, `readyPR`, `enqueuePR`, `enableAutoMerge`) | Mutation succeeds | Invalidates affected cache prefixes/keys and writes fresh observations through to `ForgeCacheStore`. |
| Safety-critical read (`merge_pr` card, `POST /merge`, `CompletionActionCoordinator`, `StandingPrWatcher`, automation `requireCurrentLabels`) | Gate evaluation | Bypasses SWR read completely, executes live forge call, and writes fresh observation through to store. |

### State restore cases

Covers restoring persisted forge state across reloads/restarts and retiring `reference-status-memory.ts` (`TEMPLATE.md` required table):

| Path or trigger | Restored value | Displayed value |
| --- | --- | --- |
| Reopen `/github` or `/github/prs` without a selection after restart | Stored page-1 list from `ForgeCacheStore` (`sync.status: 'refreshing'`) | Renders stored rows immediately with `Synced <RelativeTime>` and updating cue; updates in place when `fresh` arrives. |
| Switch between two stored issues/PRs (`/github/prs/10` → `/github/prs/20`) | Each item's stored detail/thread row from `ForgeCacheStore` | Renders target item immediately from store; triggers background refresh only if that item is past its 20 s cooldown. |
| Stored item becomes unavailable or repo offline after restore | Last stored payload with `sync.status: 'stale'` (or `'rate-limited'`), or `item: null` / evicted on 404/auth error | Offline/rate-limited keeps stored item visible with non-destructive stale banner + Retry; auth/404 eviction shows the honest Not found / Unavailable state. |
| `GithubMergeBox` restores stored merge state (`canMerge: true`) while background refresh runs (from S2.2 onward; Phase 1 keeps `prMergeState` live-only) | Stored `ForgePrMergeState` with `sync.status: 'refreshing'` or `'stale'` | Displays last-known check/review summary labelled as updating/stale; derives button enablement from `(mergeState.canMerge && sync.status === 'fresh')`, so Merge stays disabled until live confirmation arrives. |
| `origin` remote or active `gh` account changes across a restart | Stored rows belong to previous `(remote, authFingerprint)` key | `contextKey` mismatches (or `persistOnDisk: false` when local identity is unknown); restores nothing from the old context and performs a cold live read before caching under the new key. |
| Task list opens after restart (replacing `sessionStorage` `reference-status-memory.ts`) | Persisted `refStatus` rows (both status and `conflicts` array) shipped on `GET /workspace/runs-index` (and served with `conflicts` by `GET /github/ref-status` on cache hits and stale/rate-limited fallbacks) | Task chips render both last-known status and conflict indicators immediately on first paint (including while GitHub is offline), then reconcile via server-directed `recheckAfterMs`. |
