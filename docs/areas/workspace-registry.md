# Workspace registry and user home (`packages/cezar/src/home/`, `workspace/`)

Ambient home reads and test sandbox writes are enforced by `cez/home-boundary`, `cez/test-home-write`, `packages/cezar/src/home/test-marker-guard.test.ts`, `ADR 0059`, and `ADR 0060`.

## Irreducible rules

- **Split-layout isolation trap:** Setting only `HSQ_HOME` triggers legacy migration from the real `~/.cezar` and writes `MOVED.json` there. Isolating a process or test requires setting BOTH `CEZ_HOME` and `HSQ_HOME` (or using `Home.sandbox(dir)`).
- **Zero-config degradation:** A corrupt or read-only home degrades to in-memory defaults with one warning and never fails boot.
- **Schema tolerance:** Every `config.json` field must stay optional with `.catch` / `.passthrough()` so newer or malformed keys never crash older readers.
- **Separate accounts store:** Keep `agent-accounts.json` separate from `config.json` for upgrade safety. Account writes require `settingsAdmin`; remote reads respect `HSQ_BROWSE_ROOT` boundaries.
- **Lock ordering:** Always acquire the `config` lock before the `state` lock in `HomeStore` to prevent deadlocks.
- **External environment limits:** Cross-container bind mounts do not share PID namespaces for lock liveness; macOS `server-migrate` is only tested with a fake `launchctl`.
