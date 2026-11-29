# Multi-host cockpit — working plan
Status: draft

Working plan for [the multi-host cockpit spec](2026-11-30-multi-host-cockpit.md). Delete this
file when slice S5 merges and the spec moves to `Status: done`. Paths are under
`packages/cezar/` unless noted.

## Order and shared files

The slices run in order: S1 → S2 → S3 → S4 → S5. Each one starts from the `main` that holds its
predecessor. With no saved host, every slice leaves shipped behavior unchanged.

| Shared file | Owner | Others |
| --- | --- | --- |
| `src/lint/layers.json` (`feature:hosts`) | S1 | — |
| `packages/contract/src/hosts.ts` | S1 | S2 (states), S3 (projects), S4 (index rows) |
| `src/features/hosts/` registry, routes and CLI | S1 | S2 to S5 add modules; no slice rewrites another's |
| `src/home/home.ts`, `home/store.ts` (the `hosts.json` name) | S1 | — |
| `src/cli-dispatch.ts`, `src/server/` start path (no boot project) | S2 | — |
| `packages/web/src/main.tsx`, `app.tsx`, the storage helper | S3 | S4 (root pages), S5 (composer) |
| `packages/web/src/routes/global-tasks.tsx`, `components/command-palette.tsx`, `components/use-workspace-signals.ts` | S4 | — |
| `.env.example`, `docs/configuration.md` | the slice that adds a variable | — |

## Slices

### S1 — Host registry and trust rules

- Add `src/features/hosts/` as a bundled feature and its `feature:hosts` row in
  `src/lint/layers.json`. `cez/bundled-feature-import` keeps a zero baseline.
- `hosts.json` under the config root through `HomeStore`: parse before each write, refuse to
  overwrite a file that does not parse, mode `0600`.
- `hsq host add <ssh-alias> [--id <id>] [--label <text>]`, `hsq host list`,
  `hsq host remove <id>`. `add` checks the id grammar and that `local` is not used.
- Routes: `GET /api/v1/hosts` for every session (id, label, state), mutations behind
  `settingsAdmin` with `409` otherwise. SSH alias suggestions from `~/.ssh/config` only in the
  answer to a `settingsAdmin` session. The file is read, never written.
- `GET /api/v1/workspace/identity` on every server: `{ installId, version }`.
- In this slice every host has the state `unreachable` with the reason "not connected yet".
- **Verification:** registry tests (missing, corrupt, concurrent write), route tests for the
  `409` matrix in local, hosted and granted mode, `hsq plugins` lists `hosts` as bundled, a boot
  without the folder succeeds.

### S2 — SSH bootstrap, tunnel and host states

- Probe, install, adopt or start, tunnel and verify, as spec section 2 describes. Every SSH call
  uses `BatchMode=yes` and a deadline.
- `hsq host-server ensure|status|stop --json`: the commands the main server runs on the remote
  machine. `ensure` reads the cockpit leases under the home lock and writes the managed record.
- A server start with no boot project. Decide the form in this slice (a flag or a start mode)
  and cover a server with zero projects in the project routes and the cockpit's empty state.
- The start method: `systemd-run --user` when a user systemd answers, else a new session with
  no terminal through the existing detached-spawn helper. Test session end under
  `KillUserProcesses=yes` on a real machine and record the result in the spec's Evidence.
- One supervisor per host: jittered capped backoff, one immediate attempt on demand, the states
  of spec section 6.
- `hsq host test <id>` (run the bootstrap once and print each step), `hsq host stop <id>`,
  `hsq host update <id> [--now]`.
- Shell words for remote commands use `shellQuote` (`src/core/shell-env.ts`).
- **Verification:** unit tests with a fake `ssh` program for every state and for each row of the
  spec's Lock and Process exits tables; one live run against a real machine that reaches
  `connected`, survives the end of the SSH session and is adopted by a second connect.

### S3 — Gateway and the cockpit under a host prefix

- `ALL /api/v1/hosts/:hostId/api/v1/*` through `registerHttpRoute`: streamed request and
  response, the fixed request header list, no `Origin`, no `Cookie`, no `Authorization`, the
  error answers of spec section 3. The route manages its own body limit.
- `GET /api/v1/hosts/projects`: local projects and, per host, state and projects.
- Cockpit: derive the host from the path at start, set the API base and the router basename,
  and fix the two files that navigate without the router.
- One storage helper scopes per-server keys by host. Appearance keys stay shared.
- Under a host prefix: no topic WebSocket, no preview socket, preview hidden.
- Project rail with hosts; offline banner; "host not found" page.
- **Verification:** an integration test with two servers in one process group repeats the
  spike's task flow through the product gateway and asserts that no request reaches the first
  server's task routes; a test that the gateway forwards no `Origin` and no cookie; the State
  restore table as component tests; browser screenshots of the rail, a remote task and the
  offline banner in light and dark.

### S4 — Merged task index, search and attention

- The main server keeps each connected host's task index in memory: read on connect, refreshed
  when the host's workspace event feed reports a change, marked `stale` when the host is not
  connected.
- `GET /api/v1/hosts/runs-index` and `GET /api/v1/hosts/runs-search`; a workspace event when a
  host's snapshot or state changes.
- All tasks page, search and the attention marks at the root read local rows and host rows. A
  host row links to `/h/<hostId>/…`.
- **Verification:** tests for merge, stale marking, a host that does not answer a search, and a
  restart of the main server with a host offline; a benchmark with several hosts and several
  thousand rows per host before the page change, with the numbers in the PR.

### S5 — Run on, live acceptance and close-out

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
3. Env contract: every new `HSQ_*` name is in `.env.example` in the same commit.
4. `npm run build && npm run check:pack`: the tarball holds the feature and the commands that
   run on the remote machine.
