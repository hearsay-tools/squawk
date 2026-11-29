# Multi-host cockpit (remote execution on full Squawk servers)
Status: draft

Track: remote execution of [the plugin core roadmap](2026-11-18-plugin-core-roadmap.md#track-remote-execution).
Builds on [ADR 0055](../../docs/adr/0055-grant-remote-settings-administration-from-the-host.md),
[ADR 0065](../../docs/adr/0065-define-the-core-by-a-layer-map.md),
[ADR 0073](../../docs/adr/0073-add-server-slots-and-load-automations-as-a-bundled-feature.md) and the
[orchestrator MCP server](2026-11-27-orchestrator-mcp-server.md).
Baseline: `main` at `cad0e7566` (2026-11-29). Owner decisions from 2026-11-29 and 2026-11-30
(task `a3af5a68`). Paths are under `packages/cezar/` unless noted.

## Goal

Today every task runs on the machine that serves the cockpit. This design lets one cockpit start,
watch and steer tasks on other machines the user controls.

Every machine runs a full Squawk server: its own run engine, run store, projects, worktrees and
agent logins. The run engine and the agent of a task are always on the same machine. The server
that the browser is connected to (the **main server**) reaches each other server (a **remote
server**) through an SSH tunnel and forwards API calls to it (the **gateway**). A machine with a
remote server that the main server knows is a **host**.

The result for the user:

- `hsq host add <ssh-alias>` or the cockpit adds a host. The main server copies its own version
  to the machine, starts the server there and opens the tunnel.
- The project rail lists the projects of every host. A remote project opens under
  `/h/<hostId>/…` and works like a local one.
- The All tasks page, search and the needs-you marks cover every host.
- A host that cannot be reached shows as offline. Its tasks continue to run there.

The run engine does not change. No run state, wait, hold or cleanup proof gets a new case.

## Out of scope

- **Ephemeral machines** (create, wake, suspend, destroy a VM or container). Later, in this
  order: suspend and wake a machine that keeps its disk; a disposable machine with a persistent
  volume for Squawk state and logins; collecting a run before a machine is destroyed.
- **An execution host seam** (one run store, agent on another machine). An unmerged draft
  designed it (branch `cez/5431ae76`, commit `ab269bc02`). [Evidence](#evidence) says why this
  spec replaces it.
- **Work that crosses hosts:** workers, messages, automations and schedules stay inside one
  server. Moving a task between hosts is not planned.
- **A host parameter on `hsq task` and the MCP tools.** An orchestrator addresses each server's
  own MCP endpoint, as today.
- **Live preview on a remote host.** The preview socket connects to the page's own host
  (`packages/web/src/api/preview-socket.ts:41`). Under a host prefix the cockpit hides preview.
- **A browser that connects to remote servers directly.** Squawk has no login of its own
  (ADR 0055). The gateway keeps one origin and one login.
- **Installing Node.js on the remote machine.** A machine without a supported Node.js shows a
  named state with the required version.
- **A plugin seam for host kinds.** SSH is the only kind. A registry comes with the second kind
  (`VISION.md`: no plugin API before a first-party feature uses it).
- **Different Squawk versions on main and remote.** See decision 6.

## Done when

- **Outcome:** The five slices of [the plan](2026-11-30-multi-host-cockpit-plan.md) are merged.
  A user adds a machine by SSH alias, opens its projects in the cockpit, starts a task there,
  answers its question and reads its diff. The All tasks page shows local and remote tasks in one
  list. This spec is `Status: done`, the plan file is deleted and an ADR records the shape.
- **Proof:** An integration suite runs two servers and proves: a task started through the gateway
  runs on the second server; a dropped tunnel in the middle of a turn does not stop the task, the
  cockpit marks the host offline and shows the true state after the tunnel returns; the gateway
  sends no `Origin` and no cookie to the remote server. A live run against a real SSH machine
  repeats the three checks with a real agent CLI. Screenshots show the rail, a remote task and
  the offline mark.
- **Failure:** A session without `settingsAdmin` gets `409` on host add, edit and remove. The
  gateway answers `404` for an unknown host id, `502` with `code: "host-unreachable"` while the
  tunnel is down and `409` with `code: "host-version-mismatch"` when the versions differ. A
  remote server that is not in hosted mode is refused. A machine whose home identity changed is
  refused until the operator confirms it.

## Decisions

Decisions 1 to 4 are the owner's (task `a3af5a68`). The rest are design decisions of this spec.

1. **Shape: a full server per machine.** T3 Code uses this shape. The engine and the agent stay
   together, so a network break separates only the cockpit from a complete server.
2. **The main server is the gateway.** The browser talks to one origin. The main server holds
   the tunnels and forwards the calls.
3. **Ephemeral machines are out of v1.**
4. **Logins are host-owned.** Each machine keeps its own agent CLI logins, Git credentials and
   `gh` login. Nothing is copied from the main server.
5. **A host is saved before it is used.** Add, edit and remove need `settingsAdmin` (ADR 0055).
   SSH aliases found in `~/.ssh/config` are suggestions, shown only to a session with
   `settingsAdmin`. Every session may use a saved host: starting a task on a saved host is the
   same authority as starting a local task.
6. **Main and remote run the same version.** Squawk makes no compatibility promise for routes,
   and the cockpit bundle of the main server talks to the remote API. The main server copies its
   own package to the machine, so the versions match by construction. A different version blocks
   the gateway for that host. Rejected: serving the remote server's own cockpit bundle under the
   prefix. It would remove the rule, but the bundle loads its assets from the origin root
   (`packages/web/vite.config.ts`, `base: '/'`), and the spike did not test a bundle under a
   prefix.
7. **A remote server runs in hosted mode.** Then `localHandoff` and `settingsAdmin` are false
   there unless that machine's operator granted them (measured, see Evidence). The gateway
   refuses a server that reports `localHandoff: true`, because every cockpit session would get
   host-operator rights on it.
8. **Settings administration of a host stays with that host.** The grant file of ADR 0055 on the
   remote machine decides it. A grant there applies to every session that comes through the
   gateway. `hsq host add --grant-settings` runs `hsq remote-settings enable` on the machine for
   the operator and prints that consequence. Without a grant, the operator signs in to the agent
   CLIs over SSH.
9. **The tunnel ends at a loopback TCP port on the main machine.** A local process on the main
   machine can already call the main server's own port. The tunnel port gives it the same reach
   to the host, and no more. A private Unix socket is a possible later hardening.
10. **The main server never stops a remote server by itself.** T3 Code's desktop app stops the
    remote server it started when the app quits, which cuts running turns. Here only
    `hsq host stop` and `hsq host update` stop one.
11. **The host is part of the URL.** A remote project lives under `/h/<hostId>/`. A host switch
    is a page load, so no cached data of one host is shown for another.
12. **The feature is a bundled feature, `features/hosts/`.** It uses the existing server slots
    (`registerHttpRoute`, `registerCliCommand`, `registerServerHook`). Core gets no host concept.

## Architecture

### 1. Hosts and the registry

`<config>/hosts.json` (mode `0600`, written through `HomeStore`) holds the saved hosts:

```ts
interface HostEntry {
  id: string         // ^[a-z0-9][a-z0-9-]{0,31}$, never "local"; default: the SSH alias, slugged
  label: string
  kind: 'ssh'
  sshAlias: string   // passed to ssh as is; options belong in ~/.ssh/config
  installId?: string // the remote home's install id, recorded at the first connect
  addedAt: string
}
```

- With no file there are no hosts and nothing changes. A file that cannot be parsed gives no
  hosts and a warning in `hsq host list` and in the cockpit. The feature parses the file before
  each write and never overwrites a file it cannot parse.
- `hsq host add|list|remove|test|stop|update` is the host-operator CLI. The routes
  `GET /api/v1/hosts` (every session; id, label and state only) and
  `POST|PATCH|DELETE /api/v1/hosts…` (`settingsAdmin`, else `409`) serve the cockpit.
- The identity of a machine is the install id of its Squawk home
  (`home/install-marker.ts`). A new route on every server, `GET /api/v1/workspace/identity`,
  returns `{ installId, version }`. The main server records the id at the first connect and
  compares it at each later connect. A different id gives the state `identity-changed`: the
  alias now points to another machine or another home.

### 2. Bootstrap over SSH

Every SSH call uses `BatchMode=yes`, so it never prompts. A failed call sets the host state and
keeps the first line of `stderr` as the reason.

1. **Probe.** Read the Node.js version. Below the package's `engines.node`, or missing: state
   `needs-node`.
2. **Install.** If the runtime folder for the main server's version is missing, stream the main
   server's own package folder (`dist`, `web/dist`, `node_modules`, `package.json`) as a tar
   archive and unpack it to `runtime/<version>/` under the remote Squawk data root. The package
   holds no native module, so one archive fits every platform. Old runtime folders are removed
   when no server runs from them.
3. **Adopt or start.** Run `hsq host-server ensure --json` from that runtime. It reads the live
   cockpit leases of the remote home (`home/leases.ts`).
   - A live server exists: return its port, version and mode. A server that the main server did
     not start is used but never stopped or replaced.
   - None exists: start `hsq serve` in hosted mode on a loopback port, with no boot project,
     write the managed record and return the same data. The start uses `systemd-run --user`
     when the machine has a user systemd, and a new session with no terminal otherwise. The
     server must outlive the SSH session ([Process exits](#process-exits-remote-server-and-tunnel)).
4. **Tunnel.** Start `ssh -N -L 127.0.0.1:<local>:127.0.0.1:<remote>` as a child of the main
   server, with `ExitOnForwardFailure=yes` and keep-alives.
5. **Verify.** Call the identity route through the tunnel. The install id must match the entry
   and the version must equal the main server's.

`hsq serve` today registers its working folder as the boot project, even a folder that is not a
repository (measured). The start in step 3 therefore needs a way to start with no boot project.
A fresh host has no project. The user adds one in the cockpit under the host prefix, by path or
by clone URL, as on any hosted cockpit.

One supervisor per host owns reconnects: jittered, capped backoff, reset after a connection that
stays up. A gateway call for a host whose tunnel is down asks the supervisor for one immediate
attempt.

### 3. The gateway

The hosts feature registers `ALL /api/v1/hosts/:hostId/api/v1/*`. The route sits behind the
global `/api/*` request-origin guard (`core/http-route-registry.ts`), so the main server checks
`Host`, `Origin` and `Sec-Fetch-Site` before the gateway runs.

- It forwards the method, the path after the prefix, the query and the body as a stream.
- It forwards a fixed list of request headers (content type, accept, range and cache
  validators, `Last-Event-ID`). It sends no `Origin`, no `Cookie` and no `Authorization`, and
  sets `Host` to the remote loopback authority. A remote server in hosted mode accepts a write
  with no `Origin` and refuses one whose `Origin` differs from its `Host` (both measured).
- It streams the response, including server-sent events (measured).
- It answers `404` for an unknown host, `502` with `code: "host-unreachable"` when the tunnel is
  down, and `409` with `code: "host-version-mismatch"`, `"host-not-hosted"` or
  `"host-identity-changed"` for a host in that state.
- It forwards no WebSocket upgrade. See the next section.

### 4. The cockpit under a host prefix

The server already answers every non-API `GET` with the cockpit shell
(`server/static-ui.ts`). At start, the cockpit reads the path. For `/h/<hostId>/…` it sets the
API base to `/api/v1/hosts/<hostId>` (`setApiBaseUrl`, `packages/api-client/src/utils/project-scope.ts`)
and the router's basename to `/h/<hostId>`.

- With a path in the API base, the cockpit already uses plain HTTP for live updates
  (`usesFiniteTransport`, `packages/web/src/api/live-coordinator.ts`). The spike measured one
  poll about every 2 seconds. This is the v1 behavior for remote hosts.
- The topic WebSocket (`packages/web/src/api/topic-socket.ts`) and the preview socket use the
  page's own host. Under a host prefix the cockpit does not open them and hides preview.
- Client state that belongs to one server is stored per host
  ([State restore cases](#state-restore-cases-client-state-per-host)). Appearance settings stay
  shared.
- The project rail reads `GET /api/v1/hosts/projects` from the main server, at the root and
  under every prefix. It lists the local projects and each host with its state and projects. A
  link to another host is a normal link, so the page loads again.
- While the gateway answers `host-unreachable`, the cockpit shows an offline banner for the
  host and keeps the last data it has. It does not present that data as live.

### 5. Merged views

At the root, the All tasks page, search and the attention marks cover every host.

- The main server keeps the latest task index of each connected host, read from the host's
  `GET /api/v1/workspace/runs-index` and refreshed when the host's workspace event feed reports
  a change. `GET /api/v1/hosts/runs-index` returns these rows with a `hostId` on each row and a
  `stale` flag per host. The main server holds the index in memory only: after a restart of the
  main server, an offline host has no rows until it connects.
- `GET /api/v1/hosts/runs-search` sends the query to each connected host and merges the answers.
  It reports the hosts that did not answer.
- The cockpit computes attention from the rows with `deriveAttention`
  (`packages/contract/src/attention.ts`), as it does today.
- A row of a remote task links to `/h/<hostId>/p/<projectId>/tasks/<runId>`.
- In the composer at the root, **Run on** lists the hosts that have a project with the same
  repository identity. A choice opens that host's composer with the draft text.

### 6. Host states

| State | Meaning | Gateway |
| --- | --- | --- |
| `connecting` | Bootstrap or a reconnect is in progress | `502 host-unreachable` |
| `connected` | Tunnel up, identity and version verified | forwards |
| `unreachable` | SSH failed or timed out; the supervisor retries | `502 host-unreachable` |
| `needs-node` | No supported Node.js on the machine | `502 host-unreachable` |
| `version-mismatch` | A server runs there with another version | `409 host-version-mismatch` |
| `not-hosted` | The server there reports `localHandoff: true` | `409 host-not-hosted` |
| `identity-changed` | The install id differs from the saved one | `409 host-identity-changed` |

`hsq host update <id>` replaces a server that the main server started: it stops the server and
starts the main server's version. It refuses while tasks run there unless `--now` is given; the
count comes from the remote server's own CLI over SSH. A server that the main server did not
start is never replaced: the state names both versions and the user aligns them.

After an upgrade of the main server, every managed host is in `version-mismatch` until it is
updated. Its tasks continue to run meanwhile.

## Evidence

### Spike: two servers, a gateway and the unchanged cockpit (2026-11-29)

Setup: server A on the development machine and server B in a new Ubuntu 24.04 container on
another machine, both the installed package `0.19.0-dev.8915` with mock agents
(`HSQ_DRY_RUN=1`). B ran in hosted mode on loopback. An `ssh -L` tunnel through a jump host
reached B. A 100-line proxy stood in for the gateway: it forwarded `/hosts/b/*` to the tunnel
and added `<meta name="cez-api-base" content="/hosts/b">` to A's cockpit shell. The cockpit
code was not changed.

| Measurement | Result |
| --- | --- |
| API calls from the cockpit to B through the gateway | 427 calls over 32 distinct endpoints. B answered each of the 392 calls that reached it with a success status. The browser cancelled 31, and 4 failed while the tunnel was down |
| API calls that went to A while host B was selected | 0 |
| WebSocket upgrades while host B was selected | 0 (plain HTTP live updates) |
| Task flow on B from the cockpit | task created (`201`), ran, asked a question; the answer was delivered; the diff tab showed the change |
| Live update interval | one `run-event-batches` poll about every 2.0 s (30 polls) |
| Write with the browser's `Origin`, `Host` kept | passed B's guard |
| Write with `Host` rewritten to the tunnel address, `Origin` kept | `403` from B |
| Write with no `Origin` | passed B's guard |
| Capabilities of B through the gateway | `localHandoff: false`, `settingsAdmin: false` |
| Tunnel killed 0.4 s after an answer was sent | B finished the turn and asked its next question at once |
| Cockpit while the tunnel was down (24 s) | showed "Running", the last state it had, with no offline mark; 4 failed polls with backoff |
| Cockpit after the tunnel returned | showed the true state within 9 s, with no reload |
| Link to a task on B while host A was selected | "demo-b isn't registered here" |
| Client storage keys | not scoped by host (`cez-last-location`, `cez-project-locations`, `cez-new-task-draft`) |
| Task index rows | carry `projectId`, no host; `generation` and `eventSeq` are per server |
| Machine preparation | Node.js and Git on a bare container: 16 s; package copy (64 MB): 2.3 s; server listening: under 6 s |
| `hsq serve` in a folder that is not a repository | starts and registers the folder as a `not-git` boot project |

Not tested in the spike: a different version on each side, a real agent CLI, `hsq
server-install`, pasted images, the preview socket, a cockpit under a router basename, and
`systemd-run --user`. The first slice that touches each one tests it.

The findings set these rules: the gateway sends no `Origin` (section 3); the host is in the URL
and in the storage keys (sections 4 and State restore cases); an offline host is marked
(sections 4 and 5); index rows get a `hostId` (section 5); a server for a host starts with no
boot project (section 2).

### Code facts at `cad0e7566`

- The cockpit supports "a cockpit talking to a service somewhere else":
  `packages/web/src/main.tsx` reads `<meta name="cez-api-base">`, and `usesFiniteTransport`
  (`packages/web/src/api/live-coordinator.ts:44`) leaves the shared worker and the WebSocket
  when the base has a path.
- One workspace-level call per server feeds the All tasks page, search and the attention marks:
  `/workspace/events`, `/workspace/runs-index` and `/workspace/runs-search`
  (`server/workspace-routes.ts:180`, `:276`, `:313`).
- The router has no basename (`packages/web/src/app.tsx`). A text search finds two source
  files outside tests that navigate without the router.
- `settingsAdmin = localHandoff || remoteSettingsAdmin` (`server/capabilities.ts:174-184`). The
  remote grant is a per-port file that only the host CLI writes (`remote-settings.ts`).
- `server-install` writes a user systemd unit and turns on linger
  (`server-install/platforms/ubuntu-vps.ts:598-631`). No code starts `ssh` today, and no code
  forwards HTTP to another server.
- A plugin route must start with `/api/v1/` and sits behind the `/api/*` guard
  (`core/http-route-registry.ts`).

### Why not the execution host seam

Two independent reviews of the unmerged draft found 15 Critical and 23 High defects. By this
spec's classification, 13 of the Critical and 20 of the High ones exist only because the run
engine and the agent would sit on different machines: a host-contact state beside every run
state, recovery passes that fail a live remote run, automatic continuations beside a live
remote session, a daemon lease, a reverse tunnel for agent tools, event replay, liveness checks
that change from synchronous to asynchronous, and projects with no local checkout. In the shape
of this spec none of them can occur. Three problems stay in any shape: the remote process must
outlive the SSH session, someone decides who may add a host, and a destroyed machine loses what
lives only on it.

### T3 Code (`pingdotgg/t3code` at `df2cbe3`)

- Each environment is a full server with its own store. Clients connect to several
  (`docs/internals/01_architecture.md`, `05_remote.md`).
- Over SSH the client installs its exact version under `~/.t3/runtime`, starts the server with
  `nohup` on loopback, opens `ssh -L` and adopts a server that already runs
  (`packages/ssh/src/tunnel.ts`, about 3,900 lines).
- History lives only on each server. The client keeps a cache of the thread list and of opened
  idle threads. No code provisions or destroys a machine.
- Its client state package has about 72,700 lines, because the browser connects to every server
  and merges there. This spec merges on the main server instead.

## Plan

Five slices in order. `main` stays usable at shipped defaults after each one: with no saved
host, nothing changes. Details and shared files are in
[the working plan](2026-11-30-multi-host-cockpit-plan.md).

| Slice | Scope | Proves |
| --- | --- | --- |
| S1 | `features/hosts/`: registry file, `hsq host add\|list\|remove`, host routes with the ADR 0055 gate, identity route | Trust rules; no host, no change |
| S2 | SSH bootstrap, tunnel supervisor, host states, `hsq host test\|stop\|update`, start with no boot project | A real machine reaches `connected`; the server outlives the SSH session |
| S3 | Gateway route, cockpit under `/h/<hostId>`, per-host client state, project rail with hosts, offline banner | The spike's task flow in product code |
| S4 | Merged task index, search and attention at the root | One list over all hosts |
| S5 | **Run on** in the composer, live acceptance on a real machine, ADR, docs | Done when |

## Case tables

### Lock and ownership cases

| Path | Locks or claims taken, in order | Owner check and its result for a missing or unreadable record |
| --- | --- | --- |
| Write `<config>/hosts.json` | `HomeStore` write (the home lock) | Missing file: written new. File that cannot be parsed: the write is refused and the file is kept. |
| Start a remote server (`hsq host-server ensure`) | 1. The remote home lock (`withHomeLock`) around reading the cockpit leases. 2. The server's own cockpit lease when it listens. | No live lease: start. A live lease: adopt, never start a second server. A lease that cannot be read: refuse with the lease path; never remove it. |
| Managed record on the remote machine | Written by `ensure` after the lease shows the new server | Missing: the server counts as not started by the main server and is never stopped. Unreadable: the same. A record whose process is not live: removed. |
| Stop or update a remote server | 1. The host supervisor's single operation slot on the main server. 2. The managed record on the remote machine. | Managed record missing or not matching the live lease: refuse. Tasks running there without `--now`: refuse. |
| Two main servers add the same machine | None shared | Each has its own tunnel. Both adopt the one remote server. Neither may stop a server the other started: the managed record names the starter's install id. |
| Tunnel local port | The operating system picks the port; the supervisor holds the child | The port is not stored. After a restart of the main server, a new tunnel gets a new port. |

### Process exits (remote server and tunnel)

| Case | What stops it | Behavior at shipped defaults |
| --- | --- | --- |
| Remote server, normal stop | `hsq host stop <id>`, `hsq host update <id>`, or the machine's own operator | The main server sends the stop only for a server its managed record names. Running tasks there end as they do on any server stop. |
| The SSH command that started the server is interrupted before the server listens | The remote process may or may not have started | The next `ensure` reads the leases: a live server is adopted, none is started. No second server starts, because the lease decides. |
| The SSH command or the SSH session ends after the server started | Nothing | The server continues to run: a user systemd unit, or its own session with no terminal. The slice tests session end under `KillUserProcesses=yes` and names the result. |
| The main server stops or restarts | Nothing stops the remote server | The tunnel child ends with the main server. Tasks on the host continue. After the restart the supervisor connects again. |
| The remote machine restarts | The machine | No server runs there. The next connect starts one. Tasks that ran there recover as on any server start. |
| The managed record is deleted or forged | — | Deleted: the server is no longer stopped by the main server. Forged: a stop reaches only the process that the live cockpit lease names, and the lease is written by the server itself. |
| Tunnel child exits | A network break, or `hsq host stop` | The supervisor marks the host `unreachable` and retries with backoff. No remote process is touched. |

The remote server's ownership is its existing cockpit lease, taken under the home lock. This
spec adds no new lock file.

### State restore cases (client state per host)

Saved client state: last location, project locations, the new-task draft, launch settings per
project, list folds and the follow-up selection.

| Path or trigger | Restored value | Displayed value |
| --- | --- | --- |
| Open `/` with no saved state for the local server | None | The local boot project, as today. |
| Open `/h/b/` for the first time | None for host `b` | Host `b`'s boot project or its project list. Nothing from another host. |
| Switch from a project on host `a` to a project with the same id on host `b` | Each host's own saved values | The values saved for `b`. A draft written under `a` is not shown under `b`. |
| Saved location points to a project that the host no longer has | The saved location | The host's project list with the existing "not registered here" notice. |
| Open `/h/b/…` and host `b` was removed | The saved values stay stored | A "host not found" page that lists the saved hosts. Nothing is sent to another host. |
| Open `/h/b/…` and host `b` is offline | The saved values | The page with the offline banner; data the cockpit still holds is marked as not live. |
| Appearance (theme, accent, density, sidebar width) | One value for all hosts | The same on every host. |

One storage helper derives the host scope from the same value that sets the API base. No
component reads the path for it.

### Removed rule text

The roadmap is edited in the same change as this spec.

| Paragraph in `2026-11-18-plugin-core-roadmap.md` | Disposition |
| --- | --- |
| Track, first paragraph ("A runner says which agent CLI runs. An execution host says where it runs…") | Moved to the same place with "execution host" reworded to "host": the term now means a machine with a full server. |
| Track, "Two shapes give remote execution, and one does not exclude the other" and its first bullet ("Several Squawk hosts…") | Moved to the track's new paragraphs: the shape is decided, and the MCP server facts stay. "One cockpit view over several hosts is not designed" is dropped because this spec designs it. |
| Track, second bullet ("An execution host. One cockpit and one run store…") | Moved to the track's "not planned" paragraph and to this spec's Out of scope. |
| Track, "The plugin API does not give the second shape…" with its four bullets | Dropped because the second shape is not planned. The reasons are in this spec's Evidence. |
| Track, the count paragraph ("A text search at `259ec2f8c`…") | Dropped because it sized the seam that is not planned. |
| Track, "The missing seam for the second shape is an execution host…" with its four bullets | Dropped because the seam is not planned. |
| Track, "The hardest design problem of the second shape is a third outcome…" | Dropped because no run state changes in this shape. |
| Track, "The track is not filed beyond the MCP server. Its first deliverable is a spec with a new measurement…" | Moved to this spec, which is that deliverable, and to the track's link to it. |
| Open decisions, the four "Remote execution" rows | Moved to the same rows as "Decided on 2026-11-30", with the decision and a link to this spec. |

### Not applicable case tables

- **Transitions out, Resume cases:** no run state, exit, park or resume path changes. A task on
  a host is an ordinary task of that host's server.
- **Both ends:** no relationship between runs of different servers is added.
- **Tool-list kinds, Worktree cases:** unchanged.
