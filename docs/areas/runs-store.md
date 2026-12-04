# Runs store (`packages/cezar/src/runs/`)

Port discipline, method surface, migration immutability, and write ownership are enforced by `packages/cezar/src/runs/ports-guard.test.ts`, `packages/cezar/src/runs/run-database.test.ts`, `packages/cezar/src/runs/emitter-guard.test.ts`, `packages/cezar/src/runs/lifecycle-assertion-guard.test.ts`, `cez/json-valid-outside-guard`, `cez/run-history-reader`, `cez/run-fact-reader`, `cez/run-fact-write-outside-owner`, `cez/outcome-write-outside-commit-outcome`, `cez/run-store-testkit-import`, and `file-length`.

## Irreducible rules

- **Live-set-only memory:** Never load or scan the full `runs` table into memory. Add an indexed column or derived index table for new list/filter queries. Cold finished runs are frozen copies — never mutate them in place.
- **Fail closed on damage:** `RunStore.open` never treats a damaged or unreadable database as empty and leaves its bytes untouched.
- **Backwards-compatible records:** New `RunRecord` fields must be optional or defaulted so older stored rows decode cleanly.
- **Conversation lookups:** Read conversation messages and outcomes by ID via `store.conversations`, never by scanning raw arrays on a `RunRecord`.
- **Read-only dequeue fold:** Folding `task` + `queuedMessages` for display or delivery must stay read-only (`store.getRun(id).task` remains unchanged).
- **Lifecycle listener contract:** `store.lifecycle` delivers synchronously, swallows listener throws (never assert inside a listener in tests), and does not replay. Snapshot needed `run` fields synchronously or re-read after any `await`.
- **Removal slots & test sealing:** Removal slots fail closed; tests seal slots explicitly via `sealTestRunSlots()` rather than global setup.
