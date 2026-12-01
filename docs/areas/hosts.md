# Remote hosts

[AGENTS.md § Task routing](../../AGENTS.md#task-routing) points here. Read this page before you change or review this area.

## Read first

`packages/cezar/src/features/hosts/index.ts`, `packages/contract/src/hosts.ts`, `packages/cezar/src/host-server-store.ts`, `packages/api-client/src/hosts-routes.ts`, [ADR 0077](../adr/0077-run-remote-tasks-on-full-squawk-servers-behind-a-gateway.md), and [`.ai/specs/2026-11-30-multi-host-cockpit.md`](../../.ai/specs/2026-11-30-multi-host-cockpit.md)

## Overview

Remote hosts load as the bundled feature plugin `packages/cezar/src/features/hosts/` (`feature:hosts` in `packages/cezar/src/lint/layers.json`, epic hearsay-tools/squawk#4536). Every remote machine runs a full hosted Squawk server (`HSQ_REMOTE=1`, `hsq serve --no-project`) with its own run engine, SQLite run store, projects, worktrees, and agent CLI logins. The main server connects over an SSH loopback tunnel (`ssh -N -L`), proxies HTTP calls through a gateway, and maintains an in-memory task index for connected hosts. The cockpit opens remote projects under `/h/<hostId>/…`.

## Modules

Production modules under `packages/cezar/src/features/hosts/`:

| Module | Owns |
| --- | --- |
| `index.ts` | Plugin entry registering `hsq host`, `hsq host-server`, the `/api/v1/hosts*` route bundle, the gateway handler, and the `hosts` server lifecycle hook through `SquawkPluginApi`. |
| `registry.ts` | Read/write access to `<config>/hosts.json` through `HomeStore`, schema validation, and `recordHostInstallId`. |
| `registry-reconciler.ts` | Watches `<config>` (`fs.watch`, `50 ms` debounce) with a `2 s` `statSync` backstop (`HOST_REGISTRY_SYNC_INTERVAL_MS`) so CLI edits to `hosts.json` reconcile supervisors and the task index without HTTP polls. |
| `ssh-config.ts` | Read-only parser for concrete host aliases in `~/.ssh/config` (suggestions for `settingsAdmin` sessions only; never writes the file). |
| `ssh.ts` | Safe OpenSSH command runner, argv/env builders, scrubbed local environment (`PATH`, `HOME`, `USER`, `LOGNAME`, `SSH_AUTH_SOCK`, `TMPDIR`), isolated `-F` config detection, and hard SSH timeouts. |
| `tar-gz.ts` | Streaming POSIX ustar + PAX `.tar.gz` writer (`node:zlib`) supporting paths longer than 255 bytes. |
| `runtime-archive.ts` | Resolves the Squawk package and production dependency closure across global npm, `npx`/local npm, and pnpm checkouts; refuses native modules (`NativeModuleError`); stages, verifies (`hsq --version`), atomically renames `<data>/runtime/<version>/`, and prunes unused versions. |
| `start-methods.ts` | Persistence-checked start methods on the remote machine (`systemd-run --user` with linger enabled, else `detached-process.ts` where logind is absent or `KillUserProcesses=no`, else `cannot-persist`). |
| `host-server.ts` | Remote lifecycle operations (`ensure`, `status`, `stop`, `resume`, `active-tasks`) reading cockpit leases and `<state>/host-server.db`. |
| `host-server-cli.ts` | CLI parser and JSON/text output for `hsq host-server …`. |
| `bootstrap.ts` | Main-side 5-step SSH bootstrap (Probe → Install → Ensure → Tunnel → Verify) and remote status checks. |
| `tunnel.ts` | Managed `ssh -N -L 127.0.0.1:<local>:127.0.0.1:<remote>` child process and remote identity/health verification. |
| `host-actions.ts` | Main-side `stop`, `start`, and `update` lifecycle actions over SSH, checking remote `installId` before signalling anything. |
| `supervisor.ts` | Per-host supervisor (`HostSupervisor`) and manager (`HostSupervisorManager`): single operation slot per host, jittered capped backoff (`2 s` → `60 s`, ±25 %, reset after `30 s` stable), `300 s` slow checks for paused/operator-action states, `30 s` connected status polls (`10 s` deadline), and clean tunnel teardown on main server exit. |
| `admission.ts` | Shared connected-host admission check (`resolveConnectedHostTunnel`, `verifySavedHostConnected`) and bounded response text reader. |
| `gateway.ts` | Streaming HTTP proxy (`handleHostGatewayRequest`, `forwardToConnectedHost`), request allowlist, response denylist, framing, deadlines, redirect/upgrade/nested-gateway refusals, and state-to-error mapping. |
| `gateway-routes.ts` | `HttpHandlerRouteDefinition` mounting `ALL /api/v1/hosts/:hostId/api/v1/*` with `managesBodyLimit: true` and `skipCompression: true`. |
| `routes.ts` | Workspace Hono route bundle for `/api/v1/hosts`, `/api/v1/hosts/projects`, `/api/v1/hosts/runs-index`, `/api/v1/hosts/runs-search`, and `/api/v1/hosts/:id`. |
| `runs-index.ts` | `HostRunsIndexManager`: in-memory per-host task index fed via remote `/api/v1/workspace/events?runs=summary` and `/api/v1/workspace/runs-index`, `60 s` connected backstop, stale-on-disconnect, and clean teardown. |
| `runs-index-patch.ts` | Pure in-memory `HostIndexStore`, stream overlay fence, cooperative 500-row snapshot parser, incremental UTF-8 SSE parser, and sorted merge. |
| `runs-index-events.ts` | Publishes `host-run-summary`, `host-run-deleted` (dedicated monotonic `hostEventSeq`), and `host-usage` via `workspaceSummaryFeed`, plus coalesced `hosts-changed` via `workspaceEvents`. |
| `runs-search.ts` | Concurrent search fan-out (`GET /api/v1/hosts/runs-search`) with a `5 s` per-host deadline (`HOST_RUNS_SEARCH_TIMEOUT_MS`) and `unanswered` classification (`not-connected`, `deadline`, `error`). |
| `cli.ts` | Host-operator CLI (`hsq host add|list|remove|test|start|stop|update`). |

Shared modules outside `features/hosts/`:

- `packages/cezar/src/host-server-store.ts` (`feature:hosts` in `layers.json`): `node:sqlite` store for `<state>/host-server.db` (`start_claim` and `pause_records` in `BEGIN IMMEDIATE` transactions), shared by `hsq serve --start-claim` and `features/hosts/`.
- `packages/cezar/src/server/workspace-identity-routes.ts` (`shell` in `layers.json`): `GET /api/v1/workspace/identity` on every server (`{ installId, version }`).

## Routes

All routes sit behind the global `/api/*` request-origin guard (see [the HTTP API](http-api.md#plugin-http-routes-server-slots-and-streamable-http-mcp-apiv1mcp)).

| Method and path | Auth / gate | Behavior |
| --- | --- | --- |
| `GET /api/v1/workspace/identity` | Every session | Returns `{ installId, version }` for this server's home. |
| `GET /api/v1/hosts` | Every session | Returns `id`, `label`, and live `state` (plus a path-free `warning` if `hosts.json` cannot be parsed). Adds `reason`, `kind`, `sshAlias`, `installId`, `port`, `addedAt`, and `sshSuggestions` only when `settingsAdmin` is true. |
| `POST /api/v1/hosts` | `settingsAdmin` (`409` otherwise) | Adds a host entry (`201`). Reserves `local`, `projects`, `runs-index`, and `runs-search`. Reconciles immediately. |
| `PATCH /api/v1/hosts/:id` | `settingsAdmin` (`409` otherwise) | Updates `label`, `sshAlias`, or `port` (`null` clears a pinned port). Reconciles immediately. |
| `DELETE /api/v1/hosts/:id` | `settingsAdmin` (`409` otherwise) | Removes a host entry, closes its tunnel, and drops its in-memory index rows. |
| `GET /api/v1/hosts/projects` | Every session | Returns local projects plus each saved host's `id`, `label`, `state`, and `projects` (`[...]` connected, `[]` not connected, `null` read failed; `5 s` deadline, `1 MiB` cap; omits hosts removed or replaced mid-call). |
| `GET /api/v1/hosts/runs-index[?hostId=<id>]` | Every session | Reads strictly from memory (never waits on a host; remote rows only). Returns `{ runs, hosts, generation, eventSeq, warning? }`. |
| `GET /api/v1/hosts/runs-search?q=&limit=` | Every session | Fans out across admitted connected hosts (`5 s` per-host deadline, starts no connection attempt) and returns `{ runs, truncated, unanswered, warning? }`. |
| `ALL /api/v1/hosts/:hostId/api/v1/*` | Every session; `managesBodyLimit: true`, `skipCompression: true` | Streams request and response bodies (including SSE) to `127.0.0.1:<localPort>`. Fixed request header allowlist (no `Origin`, `Cookie`, `Authorization`), response header denylist, no redirects except `304`, no WebSocket upgrades, no nested gateway paths. Deadlines: `10 s` connect, `60 s` upload idle, `60 s` `GET`/`HEAD` headers, `630 s` other-method headers. All gateway error replies carry `cache-control: no-store`. |

## CLI commands

Host-operator commands (`cli.ts`):

- `hsq host add <ssh-alias> [--id <id>] [--label <text>] [--port <n>] [--json]`
- `hsq host list [--json]` (reads live host states from a running local cockpit of the same home when present)
- `hsq host remove <id> [--json]`
- `hsq host test <id> [--json]` (runs the 5-step bootstrap once, prints each step, closes its temporary tunnel)
- `hsq host start <id> [--json]` (verifies remote `installId`, clears pause record via `host-server resume`, verifies connection)
- `hsq host stop <id> [--json]` (verifies remote `installId`, records pause and stops a live managed server owned by this home; fails and changes nothing if unreachable)
- `hsq host update <id> [--now] [--json]` (verifies remote `installId`, counts active tasks via `host-server active-tasks` unless `--now`, replaces a managed server with the main version; never replaces an unmanaged server)

Remote-machine commands (`host-server-cli.ts`, invoked over SSH by the main server):

- `hsq host-server ensure --starter-id <id> [--port <n>] [--timeout-ms <n>] [--json]`
- `hsq host-server status [--starter-id <id>] [--port <n>] [--json]`
- `hsq host-server stop --starter-id <id> [--grace-ms <n>] [--json]`
- `hsq host-server resume --starter-id <id> [--json]`
- `hsq host-server install-runtime --version <ver> --staged <dir> [--json]`
- `hsq host-server active-tasks --port <n> [--json]`

Remote server flags on `hsq serve`: `--no-project` (starts with `bootProject: null`) and `--start-claim <starter-install-id>` (claims `<state>/host-server.db` before opening resources).

## Host states

`HOST_STATES` in `packages/contract/src/hosts.ts` defines ten states:

| State | Meaning | Gateway response | Retry behavior |
| --- | --- | --- | --- |
| `connecting` | Bootstrap or reconnect is in progress. | `502 host-unreachable` | Active operation in flight. |
| `connected` | Tunnel is up; remote `installId`, `version`, and hosted mode verified. | Forwards | Polls `host-server status` every `30 s` (`10 s` deadline). |
| `unreachable` | SSH failed or timed out, or no server listens on a pinned `port`. | `502 host-unreachable` | Exponential backoff (`2 s` → `60 s`, ±25 % jitter, reset after `30 s` stable); on-demand attempt at most every `10 s`. |
| `needs-node` | Remote machine lacks Node.js meeting `engines.node`. | `502 host-unreachable` | Slow retry every `300 s`; on-demand attempt at most every `30 s`. |
| `version-mismatch` | Remote server runs a different Squawk version. | `409 host-version-mismatch` | Slow retry every `300 s`; on-demand attempt at most every `30 s`. |
| `not-hosted` | Remote server reports `localHandoff: true`. | `409 host-not-hosted` | Slow retry every `300 s`; on-demand attempt at most every `30 s`. |
| `identity-changed` | Remote `installId` differs from the saved entry; operator must remove and re-add the host. | `409 host-identity-changed` | Slow retry every `300 s`; on-demand attempt at most every `30 s`. |
| `several-servers` | Multiple unmanaged servers run on the machine and no `port` is pinned. | `409 host-several-servers` | Slow retry every `300 s`; on-demand attempt at most every `30 s`. |
| `paused` | Remote `<state>/host-server.db` holds a pause record for this main home. | `409 host-paused` | Slow check every `300 s` and on demand (at most every `30 s`); runs `ensure`, which starts nothing while paused. |
| `cannot-persist` | No start method survives SSH session end; nothing was started. | `502 host-unreachable` | Slow retry every `300 s`; on-demand attempt at most every `30 s`. |

Additional gateway error codes (`HOST_GATEWAY_ERROR_CODES`): `400 host-upgrade-unsupported`, `404 host-nested-gateway-unsupported`, and `502 host-unexpected-redirect`. Unknown or replaced host ids answer `404`.

## Registry file and writers

`<config>/hosts.json` (mode `0600`, written through `HomeStore`) stores `{ "hosts": HostEntry[] }`.

- **Writers:** the host-operator CLI (`hsq host add|remove`), HTTP mutations (`POST /api/v1/hosts`, `PATCH /api/v1/hosts/:id`, `DELETE /api/v1/hosts/:id`) for sessions with `settingsAdmin` (ADR 0055), and bootstrap (`recordHostInstallId`) on first connect.
- **Safety:** every read parses the file fresh; every write parses the file inside the `HomeStore` write lock first and refuses to overwrite a corrupt file (`corrupt` / `409`). A corrupt file yields zero hosts and a warning (`warning` in `GET /api/v1/hosts`, stderr in `hsq host list`) without pruning tracked hosts during transient corruption.
- **Identity and id grammar:** `id` matches `^[a-z0-9][a-z0-9-]{0,31}$` and never equals `local`. `POST /api/v1/hosts` and `hsq host add` also reserve `projects`, `runs-index`, and `runs-search`, while saved `hosts.json` files remain readable.
- **Multi-cockpit sharing:** multiple cockpits of one home share `<config>/hosts.json`. `HostRegistryReconciler` detects external writes via `fs.watch` and a `2 s` `statSync` backstop.

## Rules

A change in this area must keep these invariants:

- **No credential crosses hosts.** Keep the SSH scrubbed local env, `ForwardAgent=no`, and `SetEnv=_=` in `ssh.ts`, and keep `Origin`, `Cookie`, and `Authorization` out of `GATEWAY_REQUEST_HEADER_ALLOWLIST`. Remote agent logins, Git credentials, and `gh` auth stay on the remote machine.
- **One admission rule.** Every request to a host (gateway, `/api/v1/hosts/projects`, task index reader, `/api/v1/hosts/runs-search`) must pass `admission.ts` (`resolveConnectedHostTunnel` / `verifySavedHostConnected`). Never bypass the entry fingerprint check or treat an absent supervisor as connected.
- **Nothing changes with no saved host.** When `<config>/hosts.json` is absent or empty, create zero supervisors, zero index readers, zero SSH processes, and zero workspace host events, and keep local `/api/v1/workspace/*` routes and cockpit requests unchanged.
- **Re-read the registry before acting on a host.** Verify `<config>/hosts.json` before connecting, forwarding, or polling so removed or replaced host entries are refused with `404` and never routed to a stale tunnel.
- **Keep pause state in one store.** Record pause only in `<state>/host-server.db` on the remote machine (`BEGIN IMMEDIATE` transactions). Never add a pause field to `<config>/hosts.json`, never stop a remote server when the main server exits, and never restart a paused host automatically.
- **Quote every remote shell word.** Build remote SSH commands with `shellQuote` (`packages/cezar/src/core/shell-env.ts`).
- **Keep admin fields behind `settingsAdmin`.** Non-admin responses must never carry `reason`, `sshAlias`, `port`, `installId`, `addedAt`, or `sshSuggestions`.
- **Keep `features/hosts/` isolated.** Nothing outside `packages/cezar/src/features/hosts/` may import it (`cez/bundled-feature-import`, zero baseline). Booting without the folder must succeed.

## Measured limits

Measured in slice S5 (hearsay-tools/squawk#4608 and hearsay-tools/squawk#4622):

- **Main-server host task index** (`packages/cezar/scripts/benchmark-hosts-runs-index.ts`, Node `v26.13.0`, 500-row validation slices, hearsay-tools/squawk#4608):
  - Unfiltered `GET /api/v1/hosts/runs-index` at `8 × 20,000` rows (`160,000` rows, `88.22 MiB`): `347.5 ms` main-server event-loop block after a usage tick (`1,051.3 ms` response time; includes `14.4 ms` median linear merge across 160,000 rows plus JSON serialization); `17.36 MiB` memory per host.
  - Per-host `GET /api/v1/hosts/runs-index?hostId=host-0` at `20,000` rows (`11.03 MiB`): `23.0 ms` main-server event-loop block (`114.7 ms` response time).
  - Snapshot install block: `60.0 ms` at `8 × 20,000` rows. Relayed delta throughput: `28,381 events/s` (`35.2 µs/event`). Heap delta over `10,000` applied events (`1 × 20,000` rows): `+0.22 MiB`.
  - Connected backstop snapshot read runs every `60 s` per connected host (`HOST_INDEX_BACKSTOP_MS`); `GET /api/v1/hosts/runs-search` enforces a `5 s` per-host deadline (`HOST_RUNS_SEARCH_TIMEOUT_MS`); `GET /api/v1/hosts/projects` enforces a `5 s` per-host deadline (`HOST_PROJECTS_FETCH_TIMEOUT_MS`) and `1 MiB` response cap (`HOST_PROJECTS_MAX_RESPONSE_BYTES`).
- **Cockpit All tasks page** (profiling build in headless Chromium 1440×900, 34 mounted virtualized rows, hearsay-tools/squawk#4622):
  - About `1.6 ms` per `1,000` rows per row event, capped at four cache writes per second (`250 ms` write interval): `34.9 ms` median commit at `20,000` rows and `72.7 ms` (local) / `76.9 ms` (remote) median commit at `45,000` rows, with `0` renders on unchanged HTTP polls.
