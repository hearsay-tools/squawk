# Persist forge reads as a stale-while-revalidate SQLite cache

The cockpit needs a useful first answer after a restart. It also needs a current answer
before it merges a PR. Use the last successful response for display, but never use it to
approve an action. The forge remains authoritative.

## Decision

Wrap the project client from [ADR 0074](0074-put-the-git-forge-behind-the-plugin-api.md)
in two ways. The [server](../../packages/cezar/src/server/forge-cache-client.ts) shares a
cache coordinator between cockpit reads and live callers that can update or invalidate
those reads. Each server owns its cache, including behind the
[remote gateway](0077-run-remote-tasks-on-full-squawk-servers-behind-a-gateway.md).
The browser needs neither forge credentials nor a WebSocket to see a refresh finish.

### What survives a restart

Like the [projections in ADR 0045](0045-cache-transcript-facts-as-rebuildable-projections.md),
this data is disposable. [ForgeCacheStore](../../packages/cezar/src/server/forge-cache-store.ts)
opens `<home.cache>/forge-cache.db` on demand, outside `runs.db` and the checkout. It uses
`node:sqlite`, WAL, a normal busy timeout of 50 ms and file mode `0600`. The database can
contain private issue text and patches. File permissions do not encrypt it.

- Key each response by context, forge ID, method and arguments. Store JSON, successful
  sync time, error and retry time, byte count and last access. Evict least recently used
  rows above 2,000 entries or 32 MiB of payload. These limits do not bound SQLite file size.
  Above 4 MiB, drop the old disk row and use memory only. Memory has the same limits
  independently. Above 32 MiB, do not cache the response at all.
- Include checkout root and matched host, owner and repository in the context. A forge
  without `cacheContextKey()` uses this forge-scoped identity and permits disk storage.
  [GitHub](../../packages/cezar/src/features/github/github-cli.ts) derives the cache context key
  from the local remote, effective host (remote before `GH_HOST`), `GH_CONFIG_DIR` and local auth
  fingerprint. GitHub keeps no in-memory TTL response maps for the 8 read surfaces cached by
  `ForgeCacheStore` (retaining context-key derivation, in-flight singleflight coalescing,
  `repoHandleCache`/`canonicalNames`, `prNodeIdCache`, `detect`, `githubBranchForge`, and bounded
  `mergeabilityUnknownSince` timestamp tracking). Use a 16-hex SHA-256 prefix of the applicable
  environment token, otherwise the active `hosts.yml` user plus a token digest if available. Do not
  store the token as identity. No known identity means process memory only, not a disk lookup. A
  known viewer also distinguishes `@me` searches. Changing keys isolates rather than erases prior
  rows.
- Rebuild a missing or damaged cache, clearing obsolete WAL and shared-memory files.
  Check SQLite ownership (`SQFC`) and schema version (1); do not rebuild over a recognized
  foreign database. Treat invalid JSON as a miss. If the cache directory is read-only or
  opening fails, warn once per store and use bounded memory. When SQLite cannot apply an
  eviction, the store can log it in a private `.evictions` sidecar for replay. If nothing
  is writable, durable removal cannot be guaranteed.

### What a read returns

Phase 1 served ordinary stored responses for 60 seconds, then waited for the live read.
Merge preview bypassed the response store. Phase 2 added optional `sync` metadata before
switching the default to stale-while-revalidate (SWR) with the cockpit safeguards below.
This covers lists, items, threads, comment counts, checks, searches (including sidebar
filters), reference status, PR diffs and merge previews.

| Read | Result |
| --- | --- |
| Miss or explicit `refresh=1` | Await a live read or join the matching refresh. Request `refresh: true` from the driver to detach older in-flight singleflight reads (and bypass any plugin-local cache on non-GitHub forges). A successful response is `fresh`. |
| Healthy hit less than 20 seconds old | Return `fresh` without a forge call. This means recent, not checked again now. |
| Older hit | Return stored data with `syncedAt` and `refreshing`. Start one refresh per key in this coordinator. Other readers see `refreshing` while it runs, even within the cooldown. |
| Transient failure with stored data | Keep the last good payload and its timestamp. Report `stale` with the error during the 20-second in-process failure cooldown. |
| Rate limit with stored data | Report `rate-limited` with `retryAfter` when a refresh is due but paused. Do not wait out the pause on the interactive request. |
| Authentication failure, access denial or repository not found | Evict the context rather than fall back to private content. A single missing item drops its key. A cold failure has no stored answer to display. |

The GitHub gate shares four permits. It serves interactive waiters before background
waiters, FIFO within each group. Aborting a waiter costs no permit. A 429 or rate-limit
message pauses both groups for 60 seconds, doubling up to 15 minutes. A plain access
403 is not a rate limit. A cockpit refresh can run after the response and still use the
interactive lane. One refresh can start several `gh` processes.

The cockpit polls the same HTTP read every `pollAfterMs` (1,500 ms) while `refreshing`.
It stops this short poll on settlement or request error. It shows the last sync time,
progress or a stale warning with Retry. Normal list and reference timers are separate.
A successful explicit first-page refresh also invalidates other pages, searches, checks,
counts and threads.

Keep the [bounded batches of ADR 0026](0026-read-forge-state-in-bounded-shared-batches.md),
but replace its tab-local status memory. Store reference results by number, including
conflicts separately from status. `GET /workspace/runs-index` can restore both without
starting `gh`. `ForgeCacheStore` is the sole `refStatus` cache for GitHub; for external forge
plugins that still expose `cachedRefStatuses`, stored entries take precedence over driver memory
via `supplementFromMemory`, even when a conflict clears. Reference reads can fetch a missing
subset and combine it with hits. The server supplies `recheckAfterMs` for normal reconciliation.

### What must stay live

`GithubMergeBox` can show last-known requirements. It requires a successful, idle,
`fresh` preview with no pending or failed manual refresh, an open PR and an eligible
method. Confirmation must match the head. None of this authorizes the server to merge.

- Merge cards, merge submission, completion actions, standing PR watches and automation
  `requireCurrentLabels` bypass SWR. The live wrapper can write through current merge
  and reference observations. `StandingPrWatcher`, `GithubPoller.matchesCurrentLabels`
  and the boot `RunManager` in `serve-command.ts` remain live without that write-through.
  Task-session card routes do share the coordinator.
- PR creation, push, ready, merge, enqueue and auto-merge changes invalidate lists and
  searches, affected PR keys and, except for creation, checks. The coordinator cancels
  obsolete cache fills, checks context again and tracks observation order so a late
  result cannot undo a newer mutation in that coordinator.

## Consequences

[Matched measurements](https://github.com/hearsay-tools/squawk/issues/5553#issuecomment-7870597882)
show why first response and refresh completion need separate budgets. With 90-second-old
rows after restart, both versions started eight fixture processes across four reads.
Phase 2 returned the list before refresh finished. At 25 seconds it started eight where
Phase 1 started none. Synthetic delays do not predict GitHub latency or quota use.

Keep the response cache. Measure real revisit intervals, refresh counts and rate-limit
pauses before investing in a mirror. A cursor based only on `updatedAt` can miss checks,
mergeability and viewer-specific review requests. A mirror would need independent ways
to reconcile them and still could not replace live safety checks.
