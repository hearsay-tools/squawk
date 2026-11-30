# Multi-host cockpit — working plan
Status: active

Working plan for [the multi-host cockpit spec](2026-11-30-multi-host-cockpit.md), epic
hearsay-tools/squawk#4536. Delete this
file when slice S6 merges and the spec moves to `Status: done`. Paths are under
`packages/cezar/` unless noted.

## Order and shared files

The slices run in order: S1 → S2 → S3 → S4 → S5 → S6. S1 and S2 touch different files and may
run at the same time. Each later slice starts from the `main` that holds its predecessor. With
no saved host, every slice leaves shipped behavior unchanged.

| Shared file | Owner | Others |
| --- | --- | --- |
| `src/lint/layers.json` (`feature:hosts`) | S1 | — |
| `packages/contract/src/hosts.ts` | S1 | S3 (states), S4 (projects), S5 (index rows) |
| `src/features/hosts/` registry, routes and CLI | S1 | S3 to S6 add modules; no slice rewrites another's |
| `src/home/home.ts`, `home/store.ts` (the `hosts.json` name) | S1 | — |
| `src/core/server-hook-registry.ts`, `src/server/project-context.ts`, `packages/contract/src/projects.ts` (boot project) | S2 | — |
| `src/server/plugin-http-routes.ts`, `src/server/server.ts` (body-limit exemption) | S4 | — |
| `packages/web/src/main.tsx`, `app.tsx`, `components/appearance-provider.tsx`, the storage helper | S4 | S5 (root pages), S6 (composer) |
| `packages/web/src/routes/global-tasks.tsx`, `components/command-palette.tsx`, `components/use-workspace-signals.ts` | S5 | — |
| `.env.example` and `docs/configuration.md`, both at the repository root | the slice that adds a variable | — |

## Slices

### S1 — Host registry and trust rules (hearsay-tools/squawk#4537)

- Add `src/features/hosts/` as a bundled feature and its `feature:hosts` row in
  `src/lint/layers.json`. `cez/bundled-feature-import` keeps a zero baseline.
- `hosts.json` under the config root through `HomeStore`: parse before each write, refuse to
  overwrite a file that does not parse, mode `0600`. The entry is read again before each use.
- `hsq host add <ssh-alias> [--id <id>] [--label <text>] [--port <n>]`, `hsq host list`,
  `hsq host remove <id>`. `add` checks the id grammar and that `local` is not used.
- Routes: `GET /api/v1/hosts` for every session (id, label, state), mutations behind
  `settingsAdmin` with `409` otherwise. SSH alias suggestions from `~/.ssh/config` only in the
  answer to a `settingsAdmin` session. The file is read, never written.
- `GET /api/v1/workspace/identity` on every server: `{ installId, version }`.
- In this slice every host has the state `unreachable` with the reason "not connected yet".
- **Verification:** registry tests (missing, corrupt, concurrent write, two cockpits of one
  home), route tests for the `409` matrix in local, hosted and granted mode, `hsq plugins` lists
  `hosts` as bundled, a boot without the folder succeeds.

### S2 — A server with no boot project (hearsay-tools/squawk#4538)

- The boot project becomes optional: `ServerPluginContext.projects.boot` and `bootProjectId`
  (`src/core/server-hook-registry.ts`), the project routes' `bootProject`, and every reader in
  the service and the cockpit. A text search at `cad0e7566` finds about 60 references outside
  tests in the service (8 files under `server/`, the task CLI, the automations feature) and 19
  cockpit files.
- A start form with no boot project. Decide its shape here (a flag or a start mode). A plain
  `hsq serve` in a folder keeps today's behavior.
- Routes with no project scope answer a named `409` when the server has no project. The spike
  saw the cockpit post to `/api/v1/runs` with no project scope for the boot project.
- Bundled features that read the boot project (automations) handle its absence.
- The cockpit shows its empty state with the add-project flow when the server has no project.
- **Verification:** boot and route tests with zero projects; the automations feature boots with
  no boot project; a browser spec for the empty state; the saved-state rule holds: a home that
  has projects opens them unchanged.

### S3 — SSH bootstrap, tunnel and host states (hearsay-tools/squawk#4539)

- Probe, install, adopt or start, tunnel and verify, as spec section 2 describes. Every SSH call
  uses `BatchMode=yes` and a deadline.
- The runtime archive: the package and its resolved production dependency closure; fail on a
  native module; unpack to a temporary folder, check, rename.
- `hsq host-server ensure|status|stop|resume --json`: the commands the main server runs on the remote
  machine. The server process holds the start claim in `host-server.db` itself, from its first
  action; `ensure` only spawns and reads. The pause record lives in the same store and nowhere
  else, and every start, pause, resume and stop decision is one transaction there.
  `hsq host-server resume` removes the pause record.
- An entry with a pinned `port` only adopts the server on that port and never starts one.
- `hsq host stop` and `hsq host update` compare the remote install id with the entry's before
  they signal anything.
- The start methods of spec section 2: user systemd with linger on (try
  `loginctl enable-linger` for the own user first), else a new session with no terminal through
  the existing detached-spawn helper where logind does not end user processes, else the state
  `cannot-persist` and no start.
- One supervisor per host: jittered capped backoff, one immediate attempt on demand, the states
  of spec section 6. A paused host is checked at a slow interval and on a gateway call; the
  check cannot start a server while the pause record exists.
- `hsq host test <id>` (run the bootstrap once and print each step), `hsq host start <id>`,
  `hsq host stop <id>`, `hsq host update <id> [--now]`.
- Shell words for remote commands use `shellQuote` (`src/core/shell-env.ts`).
- **Verification:** unit tests with a fake `ssh` program for every state and for each row of the
  spec's Lock and Process exits tables, including two `ensure` calls at once that end with
  exactly one server, an `ensure` killed after the spawn and before the server listens followed
  by a retry that ends with exactly one serving server, a stop that races an automatic ensure from a second cockpit of the home and leaves no server in either
  order, `hsq host stop` and an explicit start (`hsq host start`) at the same time from two cockpits ending in the
  state of the later commit on both, a stop of a server in phase `starting`, a stop while the
  machine cannot be reached that changes nothing, a pinned `port` with a managed server on another port, a stop after the alias was
  pointed at another managed machine, an interrupted archive copy, and a stopped host that stays
  stopped past the retry interval and a restart; the unpacked runtime starts on a machine with
  no other `node_modules`, built from a global npm install, an `npx` install and a pnpm
  checkout; live runs on real machines, with the results recorded in the spec's Evidence: with
  linger on, the server survives the end of every session of the user; with
  `KillUserProcesses=yes` and linger refused, the host is `cannot-persist` and no server
  process is left; on a machine with no user systemd, the second method survives; a second
  connect adopts the running server.

### S4 — Gateway and the cockpit under a host prefix (hearsay-tools/squawk#4540)

- `ALL /api/v1/hosts/:hostId/api/v1/*` through `registerHttpRoute`: streamed request and
  response, the fixed request header list, no `Origin`, no `Cookie`, no `Authorization`, the
  error answers of spec section 3.
- The body-limit exemption matches exact paths today (`pluginManagedBodyLimitPaths`,
  `src/server/plugin-http-routes.ts`). Extend it to a route's path pattern so the gateway
  streams a request body instead of buffering it.
- `GET /api/v1/hosts/projects`: local projects and, per host, state and projects.
- Cockpit: derive the host from the path at start, set the API base and the router basename,
  and fix the files that navigate without the router.
- One storage helper scopes per-server keys by host. Appearance is read and written through the
  main server under every prefix.
- Under a host prefix: no topic WebSocket, no preview socket, preview hidden.
- Project rail with hosts; offline banner; "host not found" page.
- **Verification:** an integration test with two servers repeats the spike's task flow through
  the product gateway and asserts that no request reaches the first server's task routes; a
  test that the gateway forwards no `Origin` and no cookie; a large upload through the gateway
  is not buffered by the main server; the State restore table as component tests, with the
  appearance row; browser screenshots of the rail, a remote task and the offline banner in
  light and dark.

### S5 — Merged task index, search, attention and row actions (hearsay-tools/squawk#4541)

- The main server keeps each connected host's task index in memory: read on connect, refreshed
  when the host's workspace event feed reports a change, marked `stale` when the host is not
  connected.
- `GET /api/v1/hosts/runs-index` and `GET /api/v1/hosts/runs-search`; a workspace event when a
  host's snapshot or state changes.
- All tasks page, search and the attention marks at the root read local rows and host rows. A
  host row links to `/h/<hostId>/…`.
- Row actions and the bulk actions (mark all read, archive finished) address the row's host.
  The key of a row is host, project and run id together.
- **Verification:** tests for merge, stale marking, a host that does not answer a search, and a
  restart of the main server with a host offline; a test with the same project id on the local
  server and on a host, where a bulk action on the host's rows leaves the local tasks
  unchanged; a benchmark with several hosts and several thousand rows per host before the page
  change, with the numbers in the PR.

### S6 — Run on, live acceptance and close-out (hearsay-tools/squawk#4542)

- **Run on** in the composer at the root: hosts that have a project with the same repository
  identity. The draft text moves to the chosen host's composer.
- Live acceptance on a real machine with a real agent CLI: start a task, cut the tunnel in the
  middle of a turn, see the offline mark, see the true state after the tunnel returns, open the
  diff.
- An ADR records the shape, the gateway and the same-version rule. Update
  `docs/areas/http-api.md`, `docs/areas/web-ui.md`, `docs/areas/cli.md`, `docs/configuration.md`
  and the roadmap. Add `docs/areas/hosts.md` and its row in the Task routing table.
- Mark the spec `Status: done` and delete this file.

## Structural checks

1. `cez/bundled-feature-import`: no import into `features/hosts/` from outside it.
2. The layer check: `feature:hosts` imports core only through the plugin API.
3. Env contract: every new `HSQ_*` name is in the repository root's `.env.example` in the same
   commit.
4. `npm run build && npm run check:pack`: the tarball holds the feature and the commands that
   run on the remote machine.
