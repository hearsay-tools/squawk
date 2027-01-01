# Run remote tasks on full Squawk servers behind a gateway

Approved design: [multi-host cockpit](https://github.com/hearsay-tools/squawk/blob/39efa00d380dcaec8490a88ea8019d9a817bbec1/.ai/specs/2026-11-30-multi-host-cockpit.md),
including the owner's decisions of 2026-11-29 and 2026-11-30 (task `a3af5a68`). Epic
hearsay-tools/squawk#4536, Track: remote execution of the
[plugin core roadmap](../../.ai/specs/2026-11-18-plugin-core-roadmap.md#track-remote-execution).
Builds on [ADR 0055](0055-grant-remote-settings-administration-from-the-host.md),
[ADR 0065](0065-define-the-core-by-a-layer-map.md),
[ADR 0072](0072-add-a-launch-slot-and-load-bundled-feature-plugins.md), and
[ADR 0073](0073-add-server-slots-and-load-automations-as-a-bundled-feature.md).

## Decision

Squawk runs remote tasks by running a full Squawk server on each machine and connecting them
through the cockpit's own server. The run engine, run store, waits, worktrees, and run states do
not change. Paths below are under `packages/cezar/` unless noted.

### 1. Shape: one full server per machine, main server as gateway, cockpit under `/h/<hostId>`

- Every machine runs a complete Squawk server with its own run engine, SQLite run store,
  projects, worktrees, agent CLI logins, Git credentials, and `gh` authentication. The run engine
  and the agent of a task stay on the same machine, so a network break separates only the cockpit
  from a running server.
- The server the browser connects to (the **main server**) keeps a per-host SSH loopback tunnel
  (`ssh -N -L 127.0.0.1:<local>:127.0.0.1:<remote>`) to each saved remote server and forwards HTTP
  API calls through a gateway. The browser talks to one origin and never connects directly to a
  remote server.
- Remote projects open under `/h/<hostId>/…`. At startup the cockpit reads `/h/<hostId>` from the
  path (`packages/web/src/lib/host-context.ts`), sets the API base to `/api/v1/hosts/<hostId>`,
  and sets the router basename to `/h/<hostId>`. Switching hosts is a full page load, client state
  is keyed per host (`cez-host:<hostId>:<key>`), appearance stays owned by the main server, and
  topic/preview WebSockets stay off under a host prefix (live updates use finite HTTP).
- The multi-host implementation lives in the bundled feature plugin `src/features/hosts/`
  (`feature:hosts` in `src/lint/layers.json`). It registers `hsq host`, `hsq host-server`,
  workspace routes, the gateway handler, and its server lifecycle hook solely through
  `SquawkPluginApi`, with zero host concepts in core and zero outside non-test or shared-testkit
  imports (`cez/bundled-feature-import`). With no saved host, shipped behavior does not change.
- A remote server starts with `hsq serve --no-project` in hosted mode (`HSQ_REMOTE=1`), with no
  boot project (`hearsay-tools/squawk#4538`).
- In **New task** on the main server, the project picker groups checkouts with the same
  `repoIdentity` across hosts (`hearsay-tools/squawk#6324`). A missing folder does not count.
  Two checkouts on any one host keep every checkout of that repository separate. A local copy
  takes precedence. For a remote-only repository the user chooses the host if several are
  connected. This groups picker rows only: each project and its draft still belong to one host.
- In the root new-task composer, **Run on** (`packages/web/src/routes/new-task-run-on.tsx`,
  `hearsay-tools/squawk#4542`) matches remote checkouts strictly by server-computed `repoIdentity`
  (`remoteRepositoryIdentity` in `src/core/forge-registry.ts`). The in-place form (hearsay-tools/squawk#6278)
  supersedes the one-shot text transfer. Changing host changes the API scope and query keys,
  not the page or draft owner. Files stay in memory until submission. The task link in the
  success notice opens the destination server.

### 2. Gateway rules, trust boundaries, and one admission rule

- The gateway mounts at `ALL /api/v1/hosts/:hostId/api/v1/*` (`src/features/hosts/gateway.ts`,
  `gateway-routes.ts`) behind the global `/api/*` request-origin guard and opts out of main-server
  32 MiB body buffering (`managesBodyLimit: true`) and response compression
  (`skipCompression: true`) so uploads, downloads, and SSE streams pass directly to the remote
  server.
- **Request header allowlist:** the gateway forwards only `accept`, `accept-encoding`,
  `cache-control`, `content-type`, `if-match`, `if-modified-since`, `if-none-match`, `if-range`,
  `if-unmodified-since`, `last-event-id`, and `range`. It never forwards `Origin`, `Cookie`,
  `Authorization`, `Sec-Fetch-*`, or `X-Forwarded-*`, and rewrites `Host` to `127.0.0.1:<localPort>`.
- **Response header denylist and document sandbox:** the gateway drops RFC 9110 hop-by-hop
  headers (plus `proxy-connection` and Connection-nominated headers), origin-affecting headers
  (`alt-svc`, `clear-site-data`, `location`, `refresh`, `service-worker-allowed`, `set-cookie`,
  `strict-transport-security`, `www-authenticate`, and `access-control-*`), and remote policy or
  reporting headers (`content-security-policy`, `content-security-policy-report-only`, `report-to`,
  `reporting-endpoints`, and `x-content-type-options`). On every forwarded response — regardless of
  `content-type` or status — the gateway unconditionally sets `content-security-policy:
  default-src 'none'; style-src 'unsafe-inline'; form-action 'none'; base-uri 'none'; sandbox`
  (`GATEWAY_RESPONSE_CSP`) and `x-content-type-options: nosniff` (`hearsay-tools/squawk#5497`).
  Any remote HTML, XHTML, SVG, XML, or sniffable response opened at a gateway address (directly or
  through a plugin `route` link) therefore loads in an opaque origin with no scripts, forms,
  subresources, or access to the main origin, while `fetch()` JSON, SSE streams, file downloads,
  inline images, and the HTML report reader (which fetches JSON and renders inside its
  [ADR 0057](0057-run-report-scripts-in-a-nested-opaque-frame.md) frame) work unchanged. The
  gateway also refuses 3xx redirects other than `304 Not Modified` (`502 host-unexpected-redirect`),
  nested gateway paths (`404 host-nested-gateway-unsupported`), cockpit screen and component asset paths
  (`/api/v1/cockpit/screens/` and `/api/v1/cockpit/components/`, `404`, `hearsay-tools/squawk#5446`,
  `hearsay-tools/squawk#5499`), and protocol upgrades (raw
  WebSocket upgrades are closed by `src/server/upgrade-router.ts`; HTTP requests carrying `Upgrade`
  or `Connection: upgrade` answer `400 host-upgrade-unsupported`).
- **Deadlines:** `10 s` for on-demand connect (`GATEWAY_CONNECT_TIMEOUT_MS`), `60 s` for upload
  write-idle stalls (`GATEWAY_UPLOAD_IDLE_TIMEOUT_MS`), `60 s` for response headers on
  `GET`/`HEAD` (`GATEWAY_READ_HEADERS_TIMEOUT_MS`), and `630 s` for response headers on other
  methods (`GATEWAY_MUTATION_HEADERS_TIMEOUT_MS`). Response body streaming (including SSE) has no
  body deadline.
- **No credential crosses hosts:** agent logins, Git credentials, and `gh` authentication stay on
  each host. SSH calls run with `BatchMode=yes`, `ForwardAgent=no`, `ForwardX11=no`,
  `RequestTTY=no`, `SetEnv=_=`, `ControlMaster=no`, `ControlPath=none`, `ControlPersist=no`,
  `ForkAfterAuthentication=no`, and a minimal allowlisted local environment (`PATH`, `HOME`,
  `USER`, `LOGNAME`, `SSH_AUTH_SOCK`, `TMPDIR`).
- **Hosted-mode and settings-admin boundaries:** saving, editing, or removing hosts in
  `<config>/hosts.json` (mode `0600` via `HomeStore`) requires `settingsAdmin` (ADR 0055; `409`
  otherwise). Non-`settingsAdmin` sessions receive only `id`, `label`, and `state`. The gateway
  refuses any remote server that reports `localHandoff: true` (`not-hosted`, `409 host-not-hosted`).
  Settings administration on a remote machine remains governed by that machine's own ADR 0055
  grant.
- **One admission rule (`src/features/hosts/admission.ts`):** the gateway,
  `GET /api/v1/hosts/projects`, the host task index reader, and `GET /api/v1/hosts/runs-search`
  all verify the same rule before sending a request to a host: the host is still saved in
  `<config>/hosts.json`, its entry fingerprint (`sshAlias`, `port`, `addedAt`) matches what the
  supervisor tracks, its state is `connected`, and a live loopback tunnel port exists.

### 3. Same-version rule and machine identity

- Main and remote servers must run the same Squawk package version. Squawk makes no route
  compatibility promise across versions, and the main server's cockpit bundle talks directly to
  the remote API.
- Every server exposes `GET /api/v1/workspace/identity` returning `{ installId, version }`. The
  main server records `installId` on first connect and checks both fields on every connect. A
  changed `installId` moves the host to `identity-changed` (`409 host-identity-changed`) until the
  operator confirms the new machine with `hsq host remove <id>` and `hsq host add <ssh-alias>`. A
  different version moves the host to `version-mismatch` (`409 host-version-mismatch`) while tasks
  on the remote server keep running.
- During bootstrap (`src/features/hosts/bootstrap.ts`, `runtime-archive.ts`), the main server
  streams a `.tar.gz` archive of its own package (`package.json`, `dist/`, `web/dist/`) and
  resolved production dependency closure to the remote machine, refusing any native module
  (`NativeModuleError`). The remote unpacks into a temporary folder beside `<data>/runtime/`,
  verifies by running the unpacked `hsq --version`, and atomically renames to
  `<data>/runtime/<version>/`. `hsq host update <id>` replaces a managed server with the main
  version (refusing while active tasks exist unless `--now`); unmanaged servers are never replaced.
- An update never installs an older version (`hearsay-tools/squawk#6321`). The probe reads the version
  in the host's `start_claim` before anything is installed, and the update refuses a version newer
  than the main server's by full semantic version order, prerelease included, also with `--now`. A
  version that is not semantic is not compared. `hsq host stop <id>` and then `hsq host start <id>`
  stay the way to run an older version on purpose on a host that this main server started.

### 4. Start claim, pause record, and persistence-checked starts

- Remote server lifecycle state lives in `<state>/host-server.db` (`node:sqlite`,
  `src/host-server-store.ts`) on the remote machine, holding one `start_claim` row
  (`{ pid, startToken, phase, port, version, starterInstallId }`) and per-starter `pause_records`.
  Every start, pause, resume, and stop decision executes in one `BEGIN IMMEDIATE` transaction so
  concurrent cockpits or CLI calls never interleave.
- The server process itself holds the start claim (`hsq serve --no-project --start-claim
  <starterInstallId>`): it claims `starting` as its first action before opening resources and
  promotes to `running` with its bound port after listening and holding its cockpit lease.
  `hsq host-server ensure` never claims with its own PID; it spawns only by a persistence-checked
  method (`systemd-run --user` with linger enabled, or `detached-process.ts` where logind is
  absent or `KillUserProcesses=no`, else `cannot-persist` with no spawn) so the remote server
  outlives every SSH session and tunnel drop.
- The pause record exists only in `<state>/host-server.db` on the remote machine, never in
  `<config>/hosts.json`. `hsq host stop <id>` checks the remote `installId`, atomically writes the
  pause record and reads the claim, and signals only a live claim whose `starterInstallId` matches
  the calling main home (unmanaged servers are never stopped). The main server never stops a
  remote server when the main server exits, and never restarts a paused host until
  `hsq host start <id>` runs `hsq host-server resume`. Connected supervisors poll
  `hsq host-server status` every `30 s` (`10 s` SSH deadline) so a pause or stop from another
  cockpit or CLI takes effect within `40 s`.
- The `paused_at` value is the identity of a pause record (`hearsay-tools/squawk#6321`).
  `hsq host stop` always writes a new one. An update stops with `hsq host-server stop --for-update`,
  which writes a record only when the starter has none and returns its `paused_at`, and resumes with
  `hsq host-server resume --paused-at <value>`, which removes only that record. When a pause was
  there before, or a user replaced the update's record, the update starts no server and ends
  `paused`. An update that is interrupted after its stop leaves the host paused until
  `hsq host start`.

### 5. Main-server in-memory host task index

- `HostRunsIndexManager` (`src/features/hosts/runs-index.ts`) keeps each connected host's latest
  task index in memory only, fed over the host's `/api/v1/workspace/events?runs=summary` and
  `/api/v1/workspace/runs-index` through `forwardToConnectedHost` with a `60 s` backstop.
- When a host disconnects, its cached rows remain in memory marked `stale: true`. After a restart
  of the main server, an offline host has zero rows until it reconnects.
- Single-row changes emit `host-run-summary` and `host-run-deleted` with a dedicated monotonic
  `hostEventSeq` (leaving local `workspaceRunFeed` `seq` contiguous) and unnumbered `host-usage`
  exclusively to `?runs=summary` clients via `ServerPluginContext.workspaceSummaryFeed`. State,
  `stale`/`loaded`, membership, and full snapshot replacements emit `hosts-changed` on
  `workspaceEvents`.
- `GET /api/v1/hosts/runs-search` fans out concurrently across admitted connected hosts with a
  `5 s` per-host deadline, starts no connection attempt, and reports unanswered hosts as
  `not-connected`, `deadline`, or `error`.

## Consequences

- **Zero changes to the run engine.** No run state, wait, hold, recovery order, or cleanup proof
  gains a network-partition case. A dropped tunnel leaves remote tasks running uninterrupted and
  marks the host offline in the cockpit until the tunnel recovers.
- **No host concepts in core.** `layer-import.baseline.json` gains no entry and
  `cez/bundled-feature-import` stays at zero. Booting without `src/features/hosts/` succeeds.
- **Same-version coupling.** After upgrading the main server, managed remote hosts sit in
  `version-mismatch` (with tasks still running) until updated with `hsq host update <id>`.
- **No cross-host coordination.** Workers, task messaging, automations, schedules, and live
  preview stay scoped to one server. Ephemeral machine lifecycle (suspend/wake, disposable VMs,
  run collection before destroy) remains deferred.

## Considered options

- **Execution-host seam (one run store, agent process on another machine).** Rejected. An unmerged
  draft (`cez/5431ae76`, commit `ab269bc02`) drew 15 Critical and 23 High findings across two
  independent reviews; 13 Critical and 20 High existed solely because the run engine and agent sat
  on different machines (host-contact states beside every run state, recovery failing live remote
  runs, continuations racing remote sessions, daemon leases, reverse tool tunnels, event replay,
  asynchronous liveness probes, and remote-only projects). None of those occur when each machine
  runs a full server.
- **Serving each remote server's own cockpit bundle under `/h/<hostId>`.** Rejected. It would
  relax the same-version rule, but the cockpit bundle loads assets from `base: '/'` and was not
  tested behind a subpath prefix.
- **Browser connecting directly to remote servers.** Rejected. Squawk has no login of its own
  (ADR 0055); direct browser connections would break single-origin authentication and expose
  remote servers outside loopback.
- **Stopping the remote server when the main server quits.** Rejected. Closing or restarting the
  main cockpit would interrupt running remote tasks.

Implementation: [src/features/hosts/](../../packages/cezar/src/features/hosts/),
[host-server-store.ts](../../packages/cezar/src/host-server-store.ts),
[workspace-identity-routes.ts](../../packages/cezar/src/server/workspace-identity-routes.ts),
[packages/contract/src/hosts.ts](../../packages/contract/src/hosts.ts),
[packages/api-client/src/hosts-routes.ts](../../packages/api-client/src/hosts-routes.ts),
[packages/web/src/lib/host-context.ts](../../packages/web/src/lib/host-context.ts).
