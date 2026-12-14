# Share the artifact index through the feature kit

## Context

[Reports](0075-add-a-task-file-store-live-topics-and-bundled-reports-and-webhooks.md) used
private imports and stored only HTML in the project cache. Moving those imports to a public
reports module would still require host changes for each new file type. A plugin that lists
text files must work even when reports is absent (hearsay-tools/squawk#5342).

## Decision

- Core indexes every published snapshot, not arbitrary task files. Each open store shares one
  scan queue. The first read reconciles older projects even if their HTML backfill finished.
  Dirty revisions protect newer writes. Incomplete scans keep uncertain rows for retry.
- The [feature kit](../plugins.md#read-published-artifacts) exposes project routes, validation,
  search and artifact reads through the running host. Add an export only with a real consumer.
  Keep Hono out of the primary entry. Do not export SQL, cache writers or report schemas.
- Reports chooses the suffixes before grouping, so a newer text snapshot under the same key
  cannot replace an HTML version. Reports owns query validation, pagination, titles, search
  policy and live updates. The cockpit retains its typed client and views.
- The feature folder lint rule allows local modules, Node built-ins with `node:` and the two
  documented plugin entries. Reports allows no exceptions. Eleven other folders have separate
  lists of existing exceptions that can only shrink.

## Consequences and recovery

The index uses more disk and the first scan reads more files. The schema stays the same, but
an older server would display non-HTML cache rows as reports. If history disappears, unrelated
files appear or scans stop progressing, notify affected users and stop all writers. Back up
`runs.db` with its WAL using SQLite backup. Restore the earlier release and remove any host
copy that needs the new kit. For each affected database clear only the derived cache:

```sql
BEGIN;
DELETE FROM artifacts;
DELETE FROM meta WHERE key IN ('reports-backfill-complete', 'artifacts-backfill-complete');
COMMIT;
```

Restart and compare the rebuilt HTML history with the published files. Do not replace newer
runs with a database backup. The rebuild changes cache timestamps. On a disposable project,
`f41027a05` rebuilt the same report ID after `b96075a0f` indexed HTML and text under one key.
Both original file hashes stayed unchanged.
