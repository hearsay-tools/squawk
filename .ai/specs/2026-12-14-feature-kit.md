# Load reports through a shared feature kit
Status: done

## Goal

A host operator can copy the built reports folder unchanged into `<config>/plugins/` on a host without bundled reports. Another author can list published files on that same host without asking Squawk to add code for their plugin. These are separate proofs for hearsay-tools/squawk#5342, [after roadmap step 5](2026-11-18-plugin-core-roadmap.md#after-step-5).

## Out of scope

Keep reports bundled by default. Keep the Reports page and typed client in the cockpit. Do not move the other eleven features, split Preview, add project plugins, install packages, change trust, or promise API stability. Host operators still control the plugin folder under [ADR 0070](../../docs/adr/0070-load-host-folder-plugins-and-export-the-runner-kit.md).

## Done when

- Outcome: both copies give the same reports, errors and live updates. A different plugin can read non-HTML artifacts with reports absent.
- Proof: the release copy-out test, a live publication visible in the browser, and the selection counts in the roadmap cover the shipped change. Close all children and record the decisions in an ADR.
- Failure: a private import in reports fails lint. A plugin cannot obtain a second copy of Squawk by importing an unlisted package path.

## Decisions

### The kit serves features, not a feature

Only export an operation or type that a bundled feature uses in the same change. The name describes a host resource, not its first consumer. Do not add a reports subpath, route, schema, cache key or special registration to the kit. A narrow wrapper around `RunDatabase.reports` would still require host changes for another kind of file.

Use `@hearsay-tools/squawk/plugin` for registration types and the existing `z` export. Use `@hearsay-tools/squawk/plugin/feature` for typed project routes, query validation, run summaries, search, lifecycle changes and published artifact reads. A route factory creates the host's Hono router. Do not export the constructor, `RunStore`, `RunDatabase`, SQL, paths to storage, or a cache writer. Resolve the entry to the running copy in source and dist. Keep server dependencies out of the primary entry. Do not rely on the plugin resolving `node_modules`.

Keep report query validation, title fallback, HTML selection, search policy, cursor encoding and live frames in the plugin. Define report shapes locally with `z` and check them against the cockpit contract from outside the folder. The private contract package stays inside the release build. Registration still goes through `SquawkPluginApi` for routes, capability, server hooks and live topic.

### Core indexes files; plugins select them

Reuse the `artifacts` table. Store one row per published snapshot of any type. Expose a project-scoped reader through `artifactIndex(store)` with `list()` returning a promise of snapshot metadata including `id`, `runId`, `name`, `createdAt`, `size`, optional `title` and `groupKey`. The reader reconciles pending changes before returning. Keep run summaries and content checks available without exposing raw storage. Share one index per open store. A reader must work with no reports registration. Do not scan every task on each request.

Core uses the task file reader and the run's source directory, including project moves. Flush writes before reading. Serialize scans per store. Preserve revision checks on dirty markers so an older scan cannot clear a newer write. Reconcile live runs on demand and settled runs even after the last viewer leaves. Stop subscriptions and timers on close. Do not write after close or recreate deleted runs.

Reports first filters names by `/\.html?$/i`, then groups by run and artifact group key. A newer text file with the same key cannot replace an HTML version, change the total or trigger a report content update. Keep versions oldest first and order groups by latest creation time and ID descending. Preserve the existing cursor and total semantics, including promotion of an older version after a content check fails. Preserve metadata-only updates and the difference between a content event and a task title change.

## Case tables

| Case | Expected behavior |
| --- | --- |
| Old HTML-only completion marker | Scan all owned tasks once for the new index; mark complete only after successful scans. |
| Broken link, inaccessible source or partial read | Use existing task-file checks. Retain uncertain rows, schedule retry and leave incomplete work recoverable. |
| Confirmed missing file or deleted task | Remove the stale entry. Do not remove published files. |
| Legacy non-UUID task | Skip the scan and clear obsolete derived rows and retry markers. |
| Concurrent change, restart or repeated start | Reconcile pending work; do not duplicate subscriptions or lose dirty runs. |
| No reports, no artifacts | Generic reads still work and return an empty list. No reports route or live topic appears. |
| Unavailable store or malformed request | Keep the existing 409 and 400 responses. Do not start a failed store. |
| Mixed group, identical timestamps, multiple projects | Select HTML before grouping, break ties by ID and isolate stores. |

## Recovery

This is a **One-way door** because the old reader assumes every cached row describes HTML. If history disappears, a text file appears in Reports or reconciliation stops making progress, the host operator notifies affected users and stops all writers. Back up the database including any WAL, revert the release, then clear only derived rows in `artifacts` and the old and new backfill completion markers in `meta` in one transaction. Restart and let the old reader rebuild. Check history against the original published files. Do not restore an older runs database over newer runs. Cache timestamps cannot be reproduced. Exercise this procedure on a disposable mixed cache before release.

## Evidence

At `f41027a05`, reports has seven production files and 15 outside relative file-to-module pairs. Across all features 470 static pairs plus three dynamic imports in `features/workers/workspace-kinds.ts` give 473. The lint count also covers packages and repeated uses. Use the rule's own inventory, not 473, for its gate.

Shipped in hearsay-tools/squawk#5350 on 2026-12-14. All five child issues are complete.
The installed package test loaded a text reader without reports, then loaded the unchanged
reports folder. In Chromium, the open Reports page showed the published HTML without a reload.
The previous server rebuilt the HTML history without changing either published file.
See the [measured selections](2026-11-18-plugin-core-roadmap.md#after-step-5) and
[ADR 0080](../../docs/adr/0080-share-the-artifact-index-through-the-feature-kit.md).
