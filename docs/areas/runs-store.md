# Runs store and state persistence

[AGENTS.md § Task routing](../../AGENTS.md#task-routing) points here. Read this page before you change or review this area.

## Read first

`packages/cezar/src/runs/store.ts`, then `runs/ports.ts`, `runs/lifecycle.ts` and `runs/removal-slots.ts`, and [ADR 0068](../adr/0068-publish-a-run-lifecycle-and-reach-the-run-store-through-ports.md)

## Two project directories

`project-paths.ts` supplies ordered read roots: the write root, then the fallback.
The write root is `.ai/squawk/` for a moved project (a completed
migration's marker in the Git common directory, hearsay-tools/cezarion#3150) and for a fresh
project with no `.ai/cezar` path; then `.ai/cezar/` is the fallback. Every other project
writes `.ai/cezar/`. Below, "legacy" means the write root and
"`.ai/squawk/`" the fallback directory of a project that is not moved. Run IDs form a
union; the write root's record wins a duplicate. History, artifacts, handoffs, transcript facts,
worker results and cleanup proofs follow that record's source. Never select each
sidecar independently. Cold indexes use the same selection without opening a manager.

Fallback SQLite opens read-only. It never migrates schemas, imports `runs.json`,
recovers runs or changes records. Normal WAL coordination may create or update
`runs.db-wal` and `runs.db-shm`; these SQLite sidecars are the sole fallback-write
exception. An unknown/newer schema or a locked/unreadable fallback source produces
one warning and no fallback runs. It does not fail boot. A damaged legacy database
keeps its existing failure contract; fallback cannot conceal it.

When only fallback runs exist, the legacy connection stays in memory. Reads,
report-cache backfill and boot create no empty legacy `runs.db`. Fallback reads
follow the cold-read contract: detached records are deep-frozen only under Vitest;
callers write through store methods.

### Fallback families are read only until an explicit control adopts them

The family (`parent_run_id ?? id`) is the unit. A family with any member whose
winning row is under `.ai/squawk/` has run ownership `fallback`, a legacy root with
fallback workers included. The store treats it like `foreign`: it never claims or
holds the family, `record()` answers undefined, `assertWritable`, `store.eventLog.appendEvent` and
run-file writes throw `RunWriteRefusedError` (ownership `fallback`), and
`store.claims.writeRefusal` returns the `.ai/squawk/` refusal. Boot, recovery, reconcilers,
archive on merge, completion actions, retention and compression already skip
families they may not write, so they skip these too and never copy them.

`RunDatabase` is the backstop for the rows themselves: `transaction()` refuses an
upsert of a row whose winning copy is a fallback row and a delete of an ID with any
`.ai/squawk/` copy (rule A), and `takeClaims()` never takes a claim on a family with
a fallback member. The store refuses first, so a refusal means a caller bypassed the
store or another process added a fallback copy after this one queued its change.
Before the legacy database exists the refusal is `FallbackWriteRefusedError`, so it
cannot create one. Inside the transaction, after the fence, each refused row is a
`RunConflictError` conflict with reason `fallback`: the store settles that row like
any conflict (quarantine, one log line, evidence in `run_conflicts`) and commits the
rest of its batch, so a refused change is never retried and never stalls a save. The
check is per row, not per family, so a fallback member another process adds to a
family this process holds does not block its legacy rows. The
one exception is the `adoptFallback` intent, set only by `store.claims.adoptFallbackFamily`,
which the `adoptFallbackControl` middleware calls before `requireRunControl` only when the router matched a control
handler for the request's mutating method, after the Origin guard (never a preflight, a read, an unknown path, `read`, `unread`
or `DELETE /runs/:id`). Adoption copies the whole family's records and run files into
`.ai/cezar/` inside one transaction, refuses a family a live process of the migrating
binary claims, and leaves every fallback byte unchanged. A retry accepts
byte-identical files left by an interrupted copy; a differing destination refuses.
Every other explicit write to a fallback family fails with the refusal message. No
boot copy, whole-tree copy, move or symlink occurs.

| Operation | Fallback or duplicate item |
| --- | --- |
| Read a run ID | Legacy record first; all evidence follows its source |
| Automatic write to a family with a fallback member | Refused as `fallback` ownership; the caller skips it |
| Explicit run control (`adoptFallbackControl`, then `requireRunControl`) | Adopt: copy the whole family's records and run files under legacy, then write |
| Other explicit write to such a family | Refuse with the refusal message |
| Explicit logical delete of run, workflow or automation | Refuse whenever its ID/name also exists under `.ai/squawk/`, even if legacy wins |
| Refusal message | Name the `.ai/squawk/` path; tell the user to use the binary that migrated the project |
| Automatic record retention | Skip fallback and duplicate IDs; report one count per sweep |
| Automatic worktree/orphan cleanup | Skip fallback-only resources; report one count per sweep |
| Writes in a fallback worktree | Refuse agent launch/Continue, setup, preview commands and Git writes; autosave/cleanup skip with a count; diff, files and result collection remain readable |
| Byte cleanup of a legacy-only resource | Existing ownership and cleanup rules still apply |
| Legacy-only project | Existing reads, writes, imports, recovery and deletion |

No tombstone or new setting is added. The project migration engine (P4b2) rewrites the stored paths of
every affected row in one transaction; see
[project routes](project-routes.md#project-state-migration-engine). P4b3 and P5 wire and enable it.

## Rules

One embedded SQLite file per project, `.ai/cezar/runs.db` (`node:sqlite`, WAL; Node 24.21.0 is the floor, verified by build/package CI), plus one append-only NDJSON event file per run.

**Read first, in this order: `runs/run-database.ts` (SQL boundary: `transaction()`, claims, fenced writes; `runs/run-database-migrations.ts` holds the schema) and its query modules (`runs/report-rows.ts` prepares the report-cache statements, `runs/run-index-rows.ts` the tables of rows derived from records, `runs/conversation-members.ts` and `runs/automation-runs.ts` the two such indexes), `runs/run-row.ts` (record to row: columns, summary, `isLiveRecord`), `runs/raw-record.ts` (keeps unknown fields across a write), `runs/legacy-waits.ts` (upgrade-on-read of older wait fields), `runs/task-executions.ts` (core task execution, process and scope records, `store.taskExecutions`; `runs/task-resource-holders.ts` holds its generation-gone proof; `delegation/worker-executions.ts` keeps `.identity.json` and `workerDeletionEvidence` on `store.workerExecutions`), `runs/claim-families.ts` (family-claim take and busy retry), `runs/event-log.ts` (a run's event log, sequence numbers, `run.event` fan-out and reference markers, `store.eventLog`) and `runs/run-redaction.ts` (the scrub applied before an event or text is written, `store.redaction`), `runs/worker-result-commit.ts` (worker-result snapshot publish and parent pointer), `runs/owned-run-create.ts` (owned worker run and parent receipt), `runs/archive-family.ts` (family archive eligibility), `runs/run-archive.ts` (the archive flag and its cascade, archive on merge, completion actions and the transcript compressor, `store.archive`), `runs/run-read-flags.ts` (the pinned and read flags, `store.readFlags`), `runs/run-claims-topic.ts` (family claims, ownership, adoption and the fallback source, `store.claims`), `runs/run-pins.ts` (the holds that keep a run loaded, `store.runPins`), `runs/run-persistence.ts` (the durable commit, the debounced save and its timer, the fenced write and conflict handling, `store.persistence`), `runs/run-cold-reads.ts` (the held set's anchors and eviction, the cold load and decode of a row, the hold a write takes; the store's private `rows`), `runs/run-queries.ts` (the list and find queries, the archived window and its pages, the workspace search, `store.queries`), `runs/run-repo-scope.ts` (the repository a project is and the repair of the runs it rescopes, `store.repoScope`), `runs/store-open.ts` (the legacy import, open's busy retry and the load-repair SQL), `runs/store.ts` (`RunStore`, open), then `runs/run-index.ts` (read-only cold reader), `runs/legacy-index.ts` and `runs/store-open-error.ts`.** Each row holds the complete `RunRecord` JSON plus a stored `toRunSummary()` column and the few columns the store queries (`worktree_path` holds only a directory that may still exist: none once retention reclaimed it or a worker's destroy completed, `materializedWorktreePath`); `RunRecord` stays a zod schema, so new fields must still be optional or defaulted and rows written by an older Squawk still parse.

**Only the live set is in memory**: queued, running and waiting runs, runs a `RunManager` holds, pending wake timers and parents waiting on workers (`isLiveRecord`, plus `store.runPins.pin`). Finished runs load from the row on demand as fresh copies (frozen under vitest), so never keep or mutate one, and never rebuild a full scan of `runs`: add an indexed column. A JSON filter on `summary` or `data` scans the selected values. Schema 15 stores `summary` before `data`, so summary reads avoid the record’s overflow pages. SQL that reads either column's JSON goes through `guardedJsonSql` (`runs/guarded-json-sql.ts`; the oxlint AST rule `json-valid-outside-guard` refuses a hand-written `json_valid`), so a row that is not JSON answers a set value instead of failing the query; open decodes a row whose summary does not parse and the next save rewrites it (hearsay-tools/squawk#3530). A lookup by a record field goes through a table of rows derived from the record, written in the same transaction as the row (`run-index-rows.ts`): who each root's conversation names (`conversation_members`, schema 13) and which automation launched or triggered each run, with its receipt (`automation_runs`, schema 14). A fallback database derives those rows from its records on read. A delegation family is held, claimed and released as one unit (`run_claims`: session UUID, pid and start identity, checked inside the write transaction), so two processes on one project never both write a run. A foreign live run is readable and every control answers 409 `{ error }` (`requireRunControl`); `run_claims` and `run_conflicts` are private. `runs.json` is imported once on first open into `runs.db` (exact bytes kept in `runs.json.pre-sqlite.bak`, completion marker in the same transaction), never written again and never deleted; there is no dual-write, so an older Squawk sees only history up to the import.

**A root's row holds only the active part of its family conversation ledger** (hearsay-tools/squawk#4192). `conversation_archive` (schema 16, `runs/conversation-archive.ts`) holds the settled rest, keyed by `(root_id, id)` and ordered by `(root_id, created_at, id)`; `conversation_archive_members` holds who those entries name, so `conversation_members` is the union of row and archive members. A ledger commit (`commitConversation`, `commitWorkerContinuation`, `compactConversation`) moves the eligible entries (`runs/conversation-compaction.ts`) once the row holds 256 messages, in the transaction that writes the root's row; the deletion of a root deletes its archive rows in its own transaction. Never read a message or an outcome by ID from the row's arrays: ask `store.conversations` (`ConversationLedger`), which reads the row, then the archive. Capacity counts the row only (`activeLedgerHasRoom`). A fallback database's archive reads through the project view and is copied on adoption.

**History retention archives whole families**: past the newest 300 unarchived runs, a settled, unpinned root is archived with all its workers in one commit, and only when no member is live. A finished family then releases its worker directories and branches; the case table is in [the retention spec § Family end](../../.ai/specs/2026-07-18-worktree-retention.md#family-end-hearsay-toolssquawk777-hearsay-toolssquawk911-hearsay-toolssquawk2987).

**A deletion, a reclaim and a family archive ask the removal slots** (`runs/removal-slots.ts`, [ADR 0068](../adr/0068-publish-a-run-lifecycle-and-reach-the-run-store-through-ports.md)): a deletion gate (`refuse(runId, kind, dataDir)`, `kind` `history`, `worktree`, `archive-tmp` or `scratch`), a reclaim preparation (`prepare(run, { repoRoot, store })`) and a removal cleanup (`removed(runId, dataDir)`). A slot gets its context as parameters. The store and retention import no feature for this. Each process entry seals the shipped slots with `registerBuiltInRunSlots()` (`built-in-run-slots.ts`: autosave gate and cleanup, task files cleanup, worker evidence preparation) beside the bundled runner load; the bundled jobs feature adds its gate for `archive-tmp` and `scratch`. Task file kinds (`task-files/kind.ts`, starting with the core artifact kind) register and seal through `registerBuiltInRunSlots()` and `sealBuiltInRunSlots()` so run-history removal cleans every registered kind's folder. In a process that sealed none, a deletion, a reclaim, a family archive, a worker family end, the terminal scratch reap and the startup orphan sweep each throw before their first side effect. A worker admission fails closed through the worker executions registry (next paragraph): its first read of `store.workerExecutions` throws before it stops a process or appends an event. Preview has no slot: `ReclaimOptions.previewHost` is structural, and its release runs after the clean and HEAD-reachable checks and never blocks a removal. A test seals only the slots it checks with `sealTestRunSlots()` (`runs/removal-slots.testkit.ts`), or imports `built-in-run-slots.testkit.ts` (after `features/jobs/jobs.testkit.ts` when it checks the jobs gate); there is no global setup. The case table is in the spec's [Removal cases](../../.ai/specs/2026-11-21-run-lifecycle-and-store-ports.md#removal-cases).

**Every task writes core execution, process, and scope sidecars** (`runs/task-executions.ts`, `store.taskExecutions`, hearsay-tools/squawk#4762, hearsay-tools/squawk#4765): `runs/<id>.execution.json`, `runs/<id>.processes.json`, and `runs/<id>.scope.json` keep their private names, modes, and formats for both plain tasks and workers. On restart or family adoption, `RunRecovery` (`workflows/run/run-recovery.ts`) and `TaskOrphans` (`workflows/run/task-orphans.ts`) act as the single recovery owner for undecided (`starting`) execution proofs across `listRuns()`, `listWorkerIds()`, and `runs/*.execution.json`: another process's live generation is never settled here, dead recorded processes settle to `complete` (`interrupted: true`) and publish `run.execution-ended`, and live processes keep `isTaskExecutionEnded` false until they exit. `TaskScratchCleanup` (`runs/scratch-cleanup.ts`) retains terminal task scratch until `scopes.empty(id)` and `jobsDeletionGate` both clear (no live task process and no `hsq job` holds it). Worker-only records (`runs/<id>.identity.json` and `workerDeletionEvidence`) remain in the workers feature (`delegation/worker-executions.ts`), built on first use on `store.workerExecutions` from the factory registered in `runs/worker-executions-registry.ts` (`registerBuiltInRunSlots()` registers it at each entry). With none registered, the first read of `store.workerExecutions` throws before any side effect, so no worker check of a deletion, reclaim, archive or admission is skipped. A test gets the shipped factory through the shared store and RunManager testkits, or imports `delegation/worker-executions.testkit.ts`. Callers take the `TaskExecutions` or `WorkerExecutions` port; `WorkerExecutionRecords` holds what the store's own paths write, check and remove.

**A store that cannot open never reads as empty**: `RunStore.open` throws a typed `RunStoreOpenError` (`corrupt`, `busy`, `permission`, `disk-full`, `unsupported-schema`, `legacy-writer`, `other`), a damaged file is left byte-for-byte alone, and `serve` answers 409 `{ error }` for that project's routes instead of treating it as no runs. Recovery steps live in [run history recovery](../run-history-recovery.md). Cold readers (`readRunIndexFromDisk`) open `runs.db` read-only and never build a context. Spec: `.ai/specs/2026-10-05-sqlite-run-store.md`. A **queued** run's prompt stays editable until the scheduler picks it up (open-mercato/cezar#472): `task` plus the optional `queuedMessages` stack are folded into `{{task}}` at dequeue, and that fold is read-only — never write it back to the record.

**A feature observes runs through the run lifecycle, never an emitter** (`runs/lifecycle.ts`, [ADR 0068](../adr/0068-publish-a-run-lifecycle-and-reach-the-run-store-through-ports.md)). `RunStore` extends no `EventEmitter`. Each store publishes to `store.lifecycle`, typed by the port `RunLifecycleSource` (`subscribe` only), and nothing else publishes to it. The events: `run.created`, `run.updated` (`run`, `before`, `source?`), `run.status-changed` (`run`, `exit`, `from`, `to`; after the `run.updated` of the same write), `run.deleted`, `run.event` and `store.closed`. The store's in-process feeds for SSE and WebSocket are lifecycle subscribers.

- **Delivery** is synchronous, in subscription order, at the moment the store writes: after the commit on a committed write, when `touch` runs on a debounced write. A listener that throws is logged with the event type and run id, and the next listener runs; a returned promise is not awaited and its rejection is logged. A publish from inside a listener is delivered at once.
- **Payloads are values.** `before` is a shallow frozen copy taken at the entry of the write path; on a conflict, it is the held record when held, else decoded `coldBase`, or the winning row when a plain delete or fallback drop left neither. On a commit, `run` is a shallow frozen copy of what the write wrote; on a debounced write, a republish or a conflict, it is the held record (or the winning decoded row when unheld), which a later write changes in place. `run.status-changed` reads `to` before any listener runs. Never write into a payload. A listener that compares `before` with `run` compares them synchronously, before it yields; after an `await`, it copies the fields it needs first or re-reads with `store.getRun(run.id) ?? run`. A write path that changes a nested value of a held record replaces it, so `before` stays true.
- **No replay.** A subscriber gets no current runs, and a load or an adoption that applies an exit publishes nothing. So no listener keeps a map of every run; a listener that needs a baseline reads one when it starts.
- **Teardown.** `subscribe` returns the unsubscribe, and the listener's owner calls it when it stops. A `ProjectContexts.onStoreCreated` listener may return a cleanup, which runs right after `store.close()`.
- **Tests.** Never assert inside a handler: the lifecycle swallows the throw. Record, then assert after the write (`runs/lifecycle-assertion-guard.test.ts`; helpers in `runs/lifecycle-listeners.testkit.ts`). A listener test builds a `RunLifecycle` and port fakes, with no `RunStore`. `runs/emitter-guard.test.ts` fails a non-test file outside `runs/` that calls `on`, `once`, `off`, `addListener`, `removeListener`, `prependListener` or `emit` with `run`, `deleted`, `event` or `closed`.

**A caller reaches the store through a port** (`runs/ports.ts`). A port is an interface of `RunStore` method types or of the written signatures of the topic that implements it. Take a port, an intersection of ports, or a `Pick` of one port (`Pick<RunEventLog, 'appendEvent'>`); type a test fake by port. `runs/ports-guard.test.ts` refuses `Pick`, `Partial`, `Omit`, `Required` and `Readonly` of `RunStore` in every non-test file, and `RunStore[…]` (`import('…').RunStore` included) outside `runs/store.ts` and `runs/ports.ts`. Use `RunPatchInput`, `CreateRunInput` and `RunEventInput` for inputs. The spec's [ports table](../../.ai/specs/2026-11-21-run-lifecycle-and-store-ports.md#ports) lists each port and its topic.

**Each store topic is one module, exposed as a store field**: `store.eventLog`, `store.redaction`, `store.transcriptFacts`, `store.retention`, `store.archive`, `store.readFlags`, `store.workerResults`, `store.taskExecutions`, `store.workerExecutions`, `store.claims`, `store.runPins`, `store.persistence`, `store.queries` and `store.repoScope`. The module gets a narrow state object from the store. Call the field (`store.queries.listRuns()`, `store.persistence.flush()`) or take its port; `RunStore` has no forwarding method, so add none. What stays on `RunStore`: `getRun`, `isUnreadable`, the `RunWrites` commits, the inbox input methods, `liveReadSnapshot`, the private `change()`, the constructors `open` and `unavailable`, the `unavailable` getter and `close`. `runs/store.ts` stays under the default 1,000-line limit with no pin in `packages/cezar/src/file-length.baseline/`: a new topic gets its own module. A feature-owned topic registers a factory through a core registry, as `runs/worker-executions-registry.ts` does, and fails closed when none is registered.

**A member that moves onto a topic moves with `scripts/move-member.mjs`**: `node scripts/move-member.mjs <member…> --to <topic field> --receiver store --receiver this.store [--write]` rewrites `store.<member>` to `store.<topic field>.<member>` where the receiver text is one you name, in typed and untyped files alike, `store.<member>?.()` to `store.<topic field>?.<member>?.()`, so a store without the topic still answers `undefined`, and the `store` first argument of `.bind`, `.call` and `.apply` to `store.<topic field>`. It lists every site it leaves, with file and line: another receiver, a `.bind`, `.call` or `.apply` with another first argument, an object or class key (a fake or stub), a string or `Pick<…>`, and a template-string script (a child-process script in a test). A site in a `.js`, `.mjs` or `.cjs` file is marked untyped, because `tsc` never checks it. Then run `npm run typecheck` for typed receivers under other names, and run the script again without `--write` until it lists only sites you checked.

## Published report cache

Schema 10 adds `artifacts`, an HTML-only cache of owned snapshot metadata, and Schema 17 adds `group_key` (`key:<key>` when published with `--key`, otherwise `path:<sourcePath>`) and clears `reports-backfill-complete` so owned runs re-index with canonical group keys. Files remain the
source of truth. The server starts backfill after listening; lazy project contexts start it
behind the running listener. `reports-backfill-complete` in `meta` records a completed pass;
an indeterminate scan leaves it absent for retry.
Run-row transactions mark `reports-dirty:<runId>` when a row is or was live. Reconciliation
clears a marker only when its numeric revision is no newer than the directory read. Shelf queries reconcile
live and dirty runs; legacy non-UUID task IDs cannot own artifacts, so reconciliation skips
them and removes their impossible retry markers; a transition from a live to a terminal status reconciles the settled run
and dirty runs. Read, pin and archive events on terminal runs do not start reconciliation.
Listing pages through joined summaries, checks content only for the selected page and fills
past missing files. Backfill selects task IDs from the database, then uses the same bounded per-task scan as
reconciliation. The index has no filesystem imports or walks. Store-side helpers share
`entries`, `readEntry`, every artifact byte/count cap, and the artifact reader’s anchored
no-follow storage access. Any cap overflow retains the whole run cache and dirty marker. The shared artifact root helper canonicalizes only the trusted data
root, once per index after listen or on the first query. Failed resolution remains retryable.
Redirected storage retains cache rows and retry markers. Indeterminate page checks keep cached
rows in the page, so cursors never hide them; the reader handles open failures. A separate joined-summary pass counts all readable matching source summaries
without full-record or filesystem reads. That total is independent of the cursor; missing content
dropped during page filling can lower it on the next request. Indeterminate filesystem reads retain cached snapshots and a durable dirty
marker; unreadable summaries skip rows without deleting them, so repair restores their display.
History deletion removes cache rows and dirty markers with the run row.
Deleting `runs.db` removes task ownership too: artifact bytes survive, but orphan snapshots
stay outside the shelf until their source tasks are restored. Dropping the cache table alone
is unsupported; removing the completed-backfill marker lets the next pass rebuild cache rows.

Visible report shelves also demand a report-index watch. Local live events schedule
one run scan, at most once per second. A 5 s tick retries dirty runs and checks
quiet live runs. It does not scan clean settled history. The index's process-local
epoch and content/metadata counters support project-scoped shelf reconciliation;
no new durable state is required. `list()` retains its live/dirty reconciliation,
selected-page checks and retry/revision fences. Without shelf demand, startup
backfill and live-to-terminal reconciliation still run. A shelf closing before a
pending terminal scan does not cancel that reconciliation.
