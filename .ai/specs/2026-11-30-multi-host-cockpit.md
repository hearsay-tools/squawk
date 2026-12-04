# Multi-host cockpit (remote execution on full Squawk servers)
Status: done

Track: remote execution of [the plugin core roadmap](2026-11-18-plugin-core-roadmap.md#track-remote-execution).
ADR: [ADR 0077](../../docs/adr/0077-run-remote-tasks-on-full-squawk-servers-behind-a-gateway.md).
Area doc: [docs/areas/hosts.md](../../docs/areas/hosts.md).
Builds on [ADR 0055](../../docs/adr/0055-grant-remote-settings-administration-from-the-host.md),
[ADR 0065](../../docs/adr/0065-define-the-core-by-a-layer-map.md),
[ADR 0073](../../docs/adr/0073-add-server-slots-and-load-automations-as-a-bundled-feature.md) and the
[orchestrator MCP server](2026-11-27-orchestrator-mcp-server.md).
Epic: hearsay-tools/squawk#4536. Slices: hearsay-tools/squawk#4537 (S1), hearsay-tools/squawk#4538 (S2), hearsay-tools/squawk#4539 (S3), hearsay-tools/squawk#4540 (S4),
hearsay-tools/squawk#4541 (S5) and hearsay-tools/squawk#4542 (S6).
Baseline: `main` at `cad0e7566` (2026-11-29). Owner decisions from 2026-11-29 and 2026-11-30
(task `a3af5a68`); the owner approved this spec on 2026-11-30. Paths are under `packages/cezar/`
unless noted.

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

- **Outcome:** The six slices of epic hearsay-tools/squawk#4536 are merged.
  A user adds a machine by SSH alias, opens its projects in the cockpit, starts a task there,
  answers its question and reads its diff. The All tasks page shows local and remote tasks in one
  list. This spec is `Status: done`, the plan file is deleted and
  [ADR 0077](../../docs/adr/0077-run-remote-tasks-on-full-squawk-servers-behind-a-gateway.md)
  records the shape.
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
  refused until the operator confirms it. A host stopped with `hsq host stop` stays stopped: no
  retry and no gateway call starts its server again.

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
10. **The main server never stops a remote server by itself, and never restarts one the operator
    stopped.** T3 Code's desktop app stops the remote server it started when the app quits,
    which cuts running turns. Here only `hsq host stop` and `hsq host update` stop one.
    `hsq host stop` also pauses the host; only `hsq host start` connects it again. The pause
    is recorded in one place, on the machine.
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
  port?: number      // pins the server on this port; a pinned entry never starts a server
  addedAt: string
}
```

- With no file there are no hosts and nothing changes. A file that cannot be parsed gives no
  hosts and a warning in `hsq host list` and in the cockpit. The feature parses the file before
  each write and never overwrites a file it cannot parse.
- `hsq host add|list|remove|test|start|stop|update` is the host-operator CLI. The routes
  `GET /api/v1/hosts` (every session; id, label and state only) and
  `POST|PATCH|DELETE /api/v1/hosts…` (`settingsAdmin`, else `409`) serve the cockpit.
- The identity of a machine is the install id of its Squawk home
  (`home/install-marker.ts`). A new route on every server, `GET /api/v1/workspace/identity`,
  returns `{ installId, version }`. The main server records the id at the first connect and
  compares it at each later connect. A different id gives the state `identity-changed`: the
  alias now points to another machine or another home.
- The registry belongs to the main home. Several cockpits of one home share the file and the
  same hosts. Each cockpit reads an entry again before it acts on it, as the remote-settings
  grant is read on each request.

### 2. Bootstrap over SSH

Every SSH call uses `BatchMode=yes`, so it never prompts. A failed call sets the host state and
keeps the first line of `stderr` as the reason.

1. **Probe.** Read the Node.js version. Below the package's `engines.node`, or missing: state
   `needs-node`.
2. **Install.** If the machine has no complete runtime for the main server's version, build a
   runtime archive and unpack it under the remote Squawk data root.
   - The archive holds the package (`dist`, `web/dist`, `package.json`) and its production
     dependency closure. The closure is resolved the way Node.js resolves it from the running
     package, because the dependencies are inside the package folder only for some install
     methods: an `npx` or local install keeps them in an enclosing `node_modules`, and a pnpm
     checkout links them from a store. The spike copied a global npm install, where they are
     inside.
   - A dependency with a native module would make the archive platform-specific. The package
     has none today. The archive build fails with a named error when it finds one.
   - The archive is unpacked to a temporary folder beside `runtime/`, checked by running its
     own `hsq --version`, and then renamed to `runtime/<version>/`. Only a renamed folder
     counts as installed. An interrupted copy leaves a temporary folder that the next install
     removes. Two installs at once each use their own temporary folder, and the second rename
     finds the folder present and discards its copy.
   - Old runtime folders are removed when no server runs from them.
3. **Adopt or start.** Run `hsq host-server ensure --json` from that runtime.
   - Cockpit leases (`home/leases.ts`) only report which servers are live. They do not make a
     start exclusive, a home may run several cockpits, and a server writes its lease only when
     it listens (`home/entry.ts`). So starts are serialized by a **start claim** that the
     server process holds itself, from its first action to its exit.
   - The claim is one row in `host-server.db` in the remote state root: `{ pid, startToken,
     phase, port, version, starterInstallId }`. It is written in one committed
     `BEGIN IMMEDIATE` transaction that reads, decides and writes, as `claimJob` does
     (`features/jobs/job.ts`). A claim is live while its recorded process is live.
   - The same store holds a **pause record** for each main home that stopped its host. It is
     the only place that records a pause: the host entry on the main machine has no such
     field. Every
     decision about a managed server's life (claim, pause, resume, choice of the process to
     stop) is one such transaction in this store. Two decisions therefore never interleave:
     one commits first and the other reads its result.
   - `ensure` never claims with its own process. To start a server it spawns `hsq serve` in
     hosted mode on a loopback port, with no boot project and with the start-claim option. The
     server's first action is the claim transaction with its own process and phase `starting`.
     If a live claim exists, or a pause record exists for its starter home, the server exits
     before it opens anything. After it listens and holds its lease, it rewrites its claim to
     phase `running` with its port.
   - `ensure` then decides from what it reads, and repeats the read until a deadline:
     - A pause record for this home: start nothing and return `paused`.
     - The entry has a `port`: return the live server on that port, managed or not. If no
       server listens there, start nothing; the state is `unreachable` with the reason "no
       server on port <n>". A pinned entry never starts a server and never selects a server
       on another port.
     - A live claim in phase `running` names the **managed server**: return it.
     - A live claim in phase `starting`: a server is starting, whoever spawned it. Wait.
     - No live claim, and one live lease: return that server. It is **unmanaged**: used, but
       never stopped or replaced. Several live leases: the state is `several-servers` and
       names the ports; the operator pins one with `port`.
     - No live claim and no live lease: spawn a server as above, then read again.
   - When `ensure` returns `paused`, the supervisor opens no tunnel and the host state is
     `paused`. A stop that commits just after `ensure` returned a server ends that server; the
     tunnel then fails, and the next `ensure` returns `paused`.
   - Two `ensure` calls at once may both spawn. Only one server commits the claim; the other
     exits. An `ensure` that dies at any point changes nothing: the server it spawned holds its
     own claim, and the next `ensure` waits for it or adopts it.
   - The server must outlive every SSH session, also the tunnel's: a network break must not
     stop the tasks. `ensure` therefore spawns only by a method it has checked on that machine:
     1. **User systemd with linger on:** `systemd-run --user`. Without linger, the user's
        systemd and its services stop when the user's last session ends. If linger is off,
        `ensure` first runs `loginctl enable-linger` for its own user, which needs no other
        right where the machine's policy allows it.
     2. **A new session with no terminal,** on a machine with no logind (macOS) or where
        logind does not end a user's processes with the session (`KillUserProcesses=no`, read
        from logind). Where logind does end them, a new session does not leave the session
        scope, so this method is not used.
     3. **Neither holds:** `ensure` starts nothing. The host state is `cannot-persist` and
        names the one command the machine's operator runs (`loginctl enable-linger <user>`
        with the needed right).
4. **Tunnel.** Start `ssh -N -L 127.0.0.1:<local>:127.0.0.1:<remote>` as a child of the main
   server, with `ExitOnForwardFailure=yes` and keep-alives.
5. **Verify.** Call the identity route through the tunnel. The install id must match the entry
   and the version must equal the main server's.

`hsq serve` today registers its working folder as the boot project, even a folder that is not a
repository (measured). The start in step 3 therefore needs a server with no boot project. That
is a change of its own: the boot project is a required part of the server's plugin context
(`core/server-hook-registry.ts`), and about 60 places in the service and 19 cockpit files read
it. Slice S2 makes it optional before the bootstrap slice uses it. A fresh host has no project.
The user adds one in the cockpit under the host prefix, by path or by clone URL, as on any
hosted cockpit.

One supervisor per host owns reconnects: jittered, capped backoff (2 s initial, doubling to 60 s,
±25 % jitter), reset after a connection stays up for 30 s. A gateway call for a host whose tunnel
is down asks the supervisor for one immediate attempt. For a paused host the supervisor checks
again at a 300 s slow interval and on a gateway call, at most once per backoff interval. A check
runs `ensure`, which starts nothing while the pause record exists, so a check never undoes a stop.
It is how a cockpit learns that another cockpit or the CLI started the host again. Operator-action
states (`needs-node`, `version-mismatch`, `not-hosted`, `identity-changed`, `several-servers`,
`cannot-persist`) also retry every 300 s and on demand. While connected, the supervisor polls
`hsq host-server status` over SSH every 30 s (10 s SSH deadline, 40 s max bound) so a stop of an
unmanaged server pauses every connected cockpit.

### 3. The gateway

The hosts feature registers `ALL /api/v1/hosts/:hostId/api/v1/*`. The route sits behind the
global `/api/*` request-origin guard (`core/http-route-registry.ts`), so the main server checks
`Host`, `Origin` and `Sec-Fetch-Site` before the gateway runs.

- It forwards the method, the path after the prefix, the query and the body as a stream. The
  global body limit is skipped today only for exact plugin paths (`server/server.ts:345-347`),
  so slice S4 extends that rule to the gateway's path pattern. The remote server applies its
  own limit.
- It forwards a fixed list of request headers (content type, accept, range and cache
  validators, `Last-Event-ID`). It sends no `Origin`, no `Cookie` and no `Authorization`, and
  sets `Host` to the remote loopback authority. A remote server in hosted mode accepts a write
  with no `Origin` and refuses one whose `Origin` differs from its `Host` (both measured).
- It streams the response, including server-sent events (measured).
- It answers `404` for an unknown host, `502` with `code: "host-unreachable"` when the tunnel is
  down, and `409` with `code: "host-version-mismatch"`, `"host-not-hosted"`,
  `"host-identity-changed"`, `"host-several-servers"` or `"host-paused"` for a host in that
  state.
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
  ([State restore cases](#state-restore-cases-client-state-per-host)).
- Appearance has one owner: the main server. Today the cockpit takes appearance from the
  server it talks to and overwrites the browser's copy
  (`packages/web/src/components/appearance-provider.tsx`). Under a host prefix it reads and
  writes appearance through the main server's API, so a host switch does not change the theme.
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
- Every action on a row goes to the row's host. The bulk actions of the All tasks page (mark
  all read, archive finished) group their rows by host and project and send one call per group
  through that host's gateway. Today they address projects on the local API only
  (`packages/web/src/routes/global-tasks.tsx`), so a remote row with the id of a local project
  would change local tasks.
- In the composer at the root, **Run on** lists the hosts that have a project with the same
  repository identity. A choice opens that host's composer with the draft text.

### 6. Host states

| State | Meaning | Gateway |
| --- | --- | --- |
| `connecting` | Bootstrap or a reconnect is in progress | `502 host-unreachable` |
| `connected` | Tunnel up, identity and version verified | forwards |
| `unreachable` | SSH failed or timed out, or no server listens on the entry's pinned `port`; the supervisor retries | `502 host-unreachable` |
| `needs-node` | No supported Node.js on the machine | `502 host-unreachable` |
| `version-mismatch` | A server runs there with another version | `409 host-version-mismatch` |
| `not-hosted` | The server there reports `localHandoff: true` | `409 host-not-hosted` |
| `identity-changed` | The install id differs from the saved one | `409 host-identity-changed` |
| `several-servers` | Several unmanaged servers run there, no managed one, and the entry pins none | `409 host-several-servers` |
| `paused` | The machine holds a pause record for this home, written by `hsq host stop`; nothing starts there until `hsq host start` | `409 host-paused` |
| `cannot-persist` | No start method on the machine survives the end of the SSH session; nothing was started | `502 host-unreachable` |

`hsq host stop <id>` works in this order:

1. It reads the remote install id over SSH and compares it with the entry's. A different id
   means the alias now points to another machine: the state becomes `identity-changed` and
   nothing is signalled there.
2. It runs `hsq host-server stop` on the machine. In one transaction that command writes the
   pause record for this home and reads the start claim. If the claim is live and names this
   home, in phase `starting` or `running`, the command signals the process that the claim
   records, identified by its process id and start token. An unmanaged server is not stopped.
3. It closes the tunnel. The host state is `paused`.

If the machine cannot be reached, `hsq host stop` fails with a named error and changes
nothing: no pause exists anywhere, and the supervisor continues to retry.

`hsq host start <id>` first reads the remote install id over SSH and compares it with the entry's
(as `hsq host stop` does): a different id gives `identity-changed` and leaves any pause record on
that machine unchanged. When the id matches (or the entry has none yet), it runs
`hsq host-server resume` on the machine, which removes the pause record in one transaction, and
then connects. Both commands need `settingsAdmin`.

A host in `identity-changed` stays refused until the operator confirms the new machine by running
`hsq host remove <id>` followed by `hsq host add <ssh-alias>` (the new entry has no recorded
install id and records the new machine's id on its first connect). The `identity-changed` reason
names those two commands.

A stop and a start are each one transaction in one store, so they cannot leave two places in
disagreement. When two cockpits run them at the same time, the later commit decides, and each
cockpit reads the result at its next `ensure`. A start from another cockpit that runs during a
stop either committed its claim first, and step 2 ends that process, or reads the pause record
and starts nothing.

`hsq host update <id>` replaces a managed server: it stops the server and starts the main
server's version. It makes the same install id comparison first. It refuses while tasks run
there unless `--now` is given; the count comes from the remote server's own CLI over SSH. An
unmanaged server is never replaced: the state names both versions and the user aligns them.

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
the start methods. The spike started the server by hand in a container, as root, with no
session end that mattered. The first slice that touches each one tests it.

The findings set these rules: the gateway sends no `Origin` (section 3); the host is in the URL
and in the storage keys (sections 4 and State restore cases); an offline host is marked
(sections 4 and 5); index rows get a `hostId` (section 5); a server for a host starts with no
boot project (section 2).

### Live runs on lab machines (S3b, 2026-11-30)

Main machine: `OpenSSH_9.6p1 Ubuntu-3ubuntu13.20` (`packages/cezar/dist/hsq.js` built from the S3b
branch, `0.19.0`, `HSQ_DRY_RUN=1`), run in an isolated home (`env -i HOME=... PATH=...`) with
`<isolated home>/.ssh/config` (`ProxyJump` through a jump host, disposable guest keypair,
`UserKnownHostsFile` pre-seeded via `ssh-keyscan` through the jump host; host `~/.ssh/config` and
`~/.ssh/known_hosts` untouched). Each guest had only a standalone Node.js `v24.21.0` binary at
`/usr/local/bin/node` and zero `node_modules` directories before bootstrap. All created guests
were destroyed immediately after verification.

| Guest / Setup (Commit) | Command(s) | Result |
| --- | --- | --- |
| **Lab QEMU VM** (Ubuntu 24.04.5 LTS, `OpenSSH_9.6p1 Ubuntu-3ubuntu13.20`, Node `v24.21.0`, 0 other `node_modules`, non-root user, `Linger=yes`, user systemd available; built at `cfb26bce9`) | `hsq host add test-vm` then `hsq host test test-vm` | Exit 0, state `connected`. Steps: `[ok] probe: node v24.21.0 (linux)`, `[ok] install: installed runtime 0.19.0`, `[ok] ensure: managed server on 127.0.0.1:46487`, `[ok] tunnel: 127.0.0.1:34701 -> 127.0.0.1:46487`, `[ok] verify: installId=bb5fa746-b790-43b2-8ac9-0cfcb0e84d9c version=0.19.0 hosted=true (managed)`. `ensure` chose `systemd-user` (`hsq-host-server-mx3s31fn-13dafe86.service`, PID `18047`, port `46487`). |
| **Lab QEMU VM** (`sshd` `AcceptEnv *`, isolated SSH config with `SendEnv FOO` + `SetEnv BAR=1`, `FOO=main-secret-cfb26bce9` exported on main; built at `cfb26bce9`) | Control raw `ssh test-vm 'env'` vs product `runSshCommand('test-vm', 'env')` | Control received `FOO=main-secret-cfb26bce9` and `BAR=1`. Product `runSshCommand` (`BatchMode=yes`, `ForwardAgent=no`, `SetEnv=_=`, `ControlMaster=no`, `ControlPath=none`, `ControlPersist=no`, `ForkAfterAuthentication=no`, scrubbed local env `PATH`, `HOME`, `USER`, `LOGNAME`, `SSH_AUTH_SOCK`, `TMPDIR`, no `SendEnv=-*`) received `leaked: []` (exit 0). The scrubbed local environment alone blocks config `SendEnv` (`ssh -G` confirmed `SendEnv=-*` on the command line does not override later config `SendEnv`, so it is omitted); a config `SendEnv` naming one of those six kept variables would still send it, which is acceptable because none is a credential (`SSH_AUTH_SOCK` is a local socket path and `ForwardAgent=no` blocks forwarding). `SetEnv=_=` clears config `SetEnv` via first-match-wins. |
| **Lab QEMU VM** (main server `hsq serve --no-project --no-open --port 0` in isolated home; built at `cfb26bce9`) | `GET /api/v1/hosts`; stop remote systemd unit by hand (`systemctl --user stop`, not `hsq host stop`) while local `ssh -N` tunnel stays up; poll `GET /api/v1/hosts` | Initial `GET /api/v1/hosts` showed `connected` (remote PID `18047`, port `46487`, local tunnel PID `2788545`). 1 s after manual stop, tunnel PID `2788545` remained alive (`true`). At `29.1 s` (within the 40 s poll bound), status poll detected `stopped`, closed the stale tunnel, and left `connected`; at `31.6 s`, `ensure` started a new managed server (PID `18848`, port `42673`) and state returned to `connected`. |
| **Lab QEMU VM** (main server running and `connected`; built at `cfb26bce9`) | `hsq host stop test-vm --json` from CLI; poll `GET /api/v1/hosts`; wait `35 s` (past one 30 s on-demand window); `hsq host start test-vm --json`; `SIGTERM` main server | CLI `stop` exited 0 (`stopped: true`, stopped PID `18848`). At `30.3 s` (within 40 s bound), main server showed `paused` (`Host is paused by hsq host stop.`). After `35 s`, main server stayed `paused` and remote `claim` remained `null`. CLI `start` exited 0 (`wasPaused: true`, `state: connected`, PID `19514`, port `36099`). Stopping the main server left zero local tunnel processes while remote PID `19514` stayed `ready`. |
| **Lab QEMU VM** (`Linger=yes`; built at `cfb26bce9`) | Terminate every login session of the remote user (`loginctl terminate-session`), wait 3 s (`0` sessions), run `hsq host test test-vm --json` | Remote server survived session end with identical PID `19514` and port `36099`; `hsq host test` exited 0 (`connected`), adopted `127.0.0.1:36099` on local port `42593`, and remote status confirmed PID `19514` unchanged. |
| **Lab QEMU VM** (remote `~/.bashrc` prints `S3B-RC-BANNER-LINE` on stdout; built at `cfb26bce9`) | Control `ssh test-vm 'true'` vs `hsq host test test-vm` | Control printed `S3B-RC-BANNER-LINE` on stdout. `hsq host test test-vm` parsed every JSON reply past the banner line and exited 0 (`connected`, adopted `127.0.0.1:36099` on local port `37065`). |
| **Lab QEMU VM** (fresh VM before Node.js installed; built at `533079f49`) | `hsq host add test-vm` then `hsq host test test-vm` | Exit 1, state `needs-node` (`Node.js >=24.21.0 is required on test-vm (node not found).`). |
| **Lab QEMU VM** (Node `v24.21.0`, 0 other `node_modules`, user systemd available, `KillUserProcesses=yes`, polkit denies `set-self-linger`, linger off; built at `533079f49`) | `hsq host test test-vm` | Unpacked runtime `0.19.0` and passed `hsq --version`; `ensure` chose no start method and exited 1 with state `cannot-persist` naming `loginctl enable-linger <user>`; zero server processes left running. |
| **Lab unprivileged LXC** (Ubuntu 24.04 LTS, `OpenSSH_9.6p1 Ubuntu-3ubuntu13`, Node `v24.21.0`, 0 other `node_modules`, `user@1000.service` masked so user systemd unavailable, `KillUserProcesses=no` -> start method `detached`; built at `533079f49`) | `hsq host add test-lxc`, `hsq host test test-lxc`, repeat `hsq host test test-lxc --json` | First test unpacked runtime `0.19.0`, started via `detached`, reached `connected` (`managed`, remote port `40031`, PID 973, PPID 1, exit 0). Survived SSH session close; second test adopted port `40031` on local port `42195` (exit 0). |

Note from live runs: OpenSSH reads `/etc/passwd`'s `pw_dir/.ssh/config` rather than `$HOME/.ssh/config`,
so `ssh.ts` passes `-F <HOME>/.ssh/config` when `HOME` overrides `os.userInfo().homedir` (compared
by real path) and that file exists, matching `ssh-config.ts` in isolated homes without touching
`~/.ssh/config`. Known SSH-config limit: a `LocalForward` or `RemoteForward` configured for the
alias also applies to tunnel calls, so with `ExitOnForwardFailure=yes` a busy forwarded port fails
every tunnel (the host state reason shows `ssh`'s first stderr line).

### Live acceptance with a real agent CLI (S6b, 2026-12-01)

Setup: main server built from `main` at `54436f8cb` (before S5c and S6a merged;
`packages/cezar/dist/hsq.js`, `0.19.0`, no `HSQ_DRY_RUN`), run in an isolated home
(`env -i HOME=... PATH=...`) with a local scratch Git repository (`local-repo`) and an isolated SSH
config reaching a lab guest behind a real SSH hop via a disposable keypair. Host `~/.ssh/config`
and `~/.ssh/known_hosts` were untouched.

Guest machine: fresh Ubuntu 24.04.5 LTS `x86_64` QEMU VM (`OpenSSH_9.6p1 Ubuntu-3ubuntu13.20`,
Node.js `v24.22.3`, `Linger=yes`, user systemd available, scratch Git repository `demo-repo`).
Agent CLI: `pi` (`@earendil-works/pi-coding-agent` `1.7.0`), chosen because `pi` reads its
provider base URL and token directly from `~/.pi/agent/models.json` (mode `0600`) against a model
proxy the owner operates (`openai-responses` API, model `gpt-6.1-sol-fast`), needs no environment
passthrough on the remote server, and supports `cezar_ask`, file edits, and diffs natively. The
guest was destroyed immediately after the run and verified absent; the proxy config was destroyed
with it.

| Step / Proof | Action | Result |
| --- | --- | --- |
| Add and bootstrap host | `hsq host add lab-guest --label "Lab guest"` then `hsq host test lab-guest` | Both exited `0`, state `connected`. Steps: `[ok] probe: node v24.22.3 (linux)`, `[ok] install: installed runtime 0.19.0`, `[ok] ensure: managed server on 127.0.0.1:37293`, `[ok] tunnel`, `[ok] verify: version=0.19.0 hosted=true (managed)`. |
| Gateway header isolation (Done when → Proof 3) | Sent `GET /api/v1/hosts/lab-guest/api/v1/workspace/identity?wireproof=1` with `Origin`, `Cookie`, and `Authorization` while capturing loopback packets on the remote server port; registered `demo-repo` via `POST /api/v1/hosts/lab-guest/api/v1/projects` with the main server's `Origin` and a test `Cookie` | Both answered `200`. Loopback capture on the guest saw `GET /api/v1/workspace/identity?wireproof=1 HTTP/1.1` with zero `Origin`, zero `Cookie`, and zero `Authorization` headers, and `Host` rewritten to the loopback authority. |
| Cockpit rail and remote project | Opened `/h/lab-guest/p/demo-repo/` in headless Chrome (`1440×900`, light and dark) | Rail showed `This server` (`local-repo`) and `Lab guest` (`Connected`, `demo-repo`); light and dark screenshots inspected. |
| Start real remote task (Done when → Proof 1) | `POST /api/v1/hosts/lab-guest/api/v1/p/demo-repo/runs` (`runner: "pi"`, model `gpt-6.1-sol-fast` through a model proxy the owner operates, `autonomous: false`, `worktree: true`) instructing the agent to run `sleep 35`, edit `README.md`, ask via `cezar_ask`, then finish | Answered `201` (`49669f83-08f8-43d8-b454-abc22985f062`); local server stayed at `0` runs; remote task entered `running` and executed `sleep 35` mid-turn on the guest. |
| Drop tunnel mid-turn (Done when → Proof 2) | Made isolated `lab-guest` unreachable and terminated the main server's `ssh -N` tunnel child while the task was `running` mid-`sleep 35` | Main `GET /api/v1/hosts` switched to `unreachable`; gateway answered `502 host-unreachable`. Cockpit showed `Lab guest` `Offline` in the rail, the offline banner (`Lab guest is unreachable. Showing last known data — not live.`), and `Not live` beside `Running` (light and dark screenshots inspected). Direct checks on the guest confirmed the task stayed `running`, completed `sleep 35`, edited `README.md`, and entered `waiting` with its `cezar_ask` question while the tunnel remained down. |
| Recover tunnel without reload | Restored the isolated SSH config without reloading the browser tab | Within `51 s` (within the `60 s` supervisor backoff cap), the host returned to `connected` and the cockpit cleared the offline banner and displayed the `Needs your answer` `cezar_ask` card live without a reload. |
| Answer question and open diff | Clicked `Add second line` on the `cezar_ask` card in the cockpit; waited for turn 2 to settle; opened `Changes 1` (`/h/lab-guest/p/demo-repo/tasks/49669f83-08f8-43d8-b454-abc22985f062/changes`) | `pi` appended `Second line confirmed.` to `README.md` and called `cezar_done` (`status: done`, autosave commit `5033ab8` on `cez/49669f83`). Cockpit session and diff views rendered both added lines in light and dark, matching the gateway `GET .../diff` output. |

### Live mock-agent lab runs (S5c and S6a, 2026-12-01)

- **S5c (hearsay-tools/squawk#4624):** built from `824dac1b8` (plus reconnect addendum at `51f6de144`) with `HSQ_REMOTE=1` and `HSQ_DRY_RUN=1` against a lab guest behind a real SSH hop; verified root search across hosts, unanswered host notices, remote needs-you counts, and composer error clearing on reconnect. Guests were destroyed immediately after each run.
- **S6a (hearsay-tools/squawk#4626):** built from `46d584b22` with `HSQ_DRY_RUN=1` against a lab guest behind a real SSH hop; verified the **Run on** menu, draft handoff to the host composer, remote task start with an empty root composer, and leave-behind/arrival dialogs. The guest was destroyed immediately after the run.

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
  (`packages/ssh/src/`, about 3,900 lines outside tests; `tunnel.ts` has 2,378 of them).
- History lives only on each server. The client keeps a cache of the thread list and of opened
  idle threads. No code provisions or destroys a machine.
- Its client state package has about 72,700 lines, because the browser connects to every server
  and merges there. This spec merges on the main server instead.

## Plan

Six slices in order. `main` stays usable at shipped defaults after each one: with no saved
host, nothing changes. The working plan (`.ai/specs/2026-11-30-multi-host-cockpit-plan.md`) was
deleted after all six slices merged and remains in git history.

| Slice | Scope | Proves |
| --- | --- | --- |
| S1, hearsay-tools/squawk#4537 | `features/hosts/`: registry file, `hsq host add\|list\|remove`, host routes with the ADR 0055 gate, identity route | Trust rules; no host, no change |
| S2, hearsay-tools/squawk#4538 | A server with no boot project: the plugin context, the routes and the cockpit accept zero projects | A hosted server starts with an empty project list |
| S3, hearsay-tools/squawk#4539 | SSH bootstrap: runtime archive, start claim, tunnel supervisor, host states, `hsq host test\|start\|stop\|update` | A real machine reaches `connected`; the server outlives the SSH session; a stopped host stays stopped |
| S4, hearsay-tools/squawk#4540 | Gateway route, cockpit under `/h/<hostId>`, per-host client state, project rail with hosts, offline banner | The spike's task flow in product code |
| S5, hearsay-tools/squawk#4541 | Merged task index, search, attention and row actions at the root | One list over all hosts; an action reaches the row's host |
| S6, hearsay-tools/squawk#4542 | **Run on** in the composer, live acceptance on a real machine, ADR, docs | Done when |

## Case tables

### Lock and ownership cases

| Path | Locks or claims taken, in order | Owner check and its result for a missing or unreadable record |
| --- | --- | --- |
| Write `<config>/hosts.json` | `HomeStore` write (the home lock) | Missing file: written new. File that cannot be parsed: the write is refused and the file is kept. |
| Start a remote server | Taken by the server process, not by `ensure`: 1. The start claim, one `BEGIN IMMEDIATE` transaction in `host-server.db`, as its first action. 2. Its cockpit lease when it listens. 3. The start claim again, rewritten to phase `running`. | No claim row, or a row whose process is not live: the server claims. A live claim: the server exits before it opens anything. A database that cannot be read: the server exits and `ensure` refuses with the path; nothing deletes it. |
| Two `ensure` calls at once on a fresh machine | The start claim, by each spawned server | Both may spawn. One server commits the claim; the other exits. Both `ensure` calls then read the same live claim and return the same server. |
| `ensure` dies after it spawned a server and before that server listens | The start claim, held by the server | The server's claim is live from its first action, so a retry reads a live `starting` claim and waits. A retry that runs before that first action may spawn a second contender; only one of the two commits the claim and serves, and the other exits. |
| Stop or update a remote server | 1. The install id comparison over SSH. 2. One transaction in `host-server.db`: the pause record (stop only) and the read of the start claim. Two commands at once are ordered by their commits. | A remote install id that differs from the entry's: refuse with `identity-changed`; nothing is signalled. No live claim, or a claim whose `starterInstallId` is another home's: no process is stopped; the server is unmanaged for this home. Tasks running there and no `--now` (update): refuse. The machine cannot be reached: the command fails and nothing changes. |
| A stop while another cockpit of the home starts the host | The same store: the stop's transaction and the server's claim transaction | The claim committed first: the stop reads the live claim and signals that process, also in phase `starting`. The pause committed first: the server reads the pause record and exits before it opens anything. In both orders no server is left running, and the starting cockpit's next `ensure` returns `paused`. |
| `hsq host stop` and `hsq host start` at the same time, from two cockpits | The same store: one transaction each | The later commit decides whether the pause record exists. No second copy of the pause exists that could disagree. Each cockpit shows the result after its next `ensure`. |
| Two cockpits of one main home use the same host | The shared `hosts.json`; one tunnel per cockpit; the pause record on the machine | They share the entry and the one managed server. A stop by either pauses the host for both, because the pause is on the machine. Stopping the remote server does not drop an idle SSH `-N -L` tunnel by itself; for both managed and unmanaged servers, a connected supervisor polls `hsq host-server status` over SSH every 30 s (10 s deadline), closes its tunnel on `paused: true`, and enters `paused` within 40 s when the machine answers (a failed poll waits for the next one). This is one owner, the home, not two. |
| Two main homes add the same machine | None shared on the main side; the start claim on the remote side | Both adopt the one server. Only the home whose install id is the claim's `starterInstallId` may stop or update it. |
| Tunnel local port | The operating system picks the port; the supervisor holds the child | The port is not stored. After a restart of the main server, a new tunnel gets a new port. |

### Process exits (remote server and tunnel)

| Case | What stops it | Behavior at shipped defaults |
| --- | --- | --- |
| Remote server, normal stop | `hsq host stop <id>`, `hsq host update <id>`, or the machine's own operator | The main server sends the stop only for the managed server that the start claim names for this home. Running tasks there end as they do on any server stop. |
| After `hsq host stop <id>` | Nothing starts it again | The machine holds the pause record. Every `ensure` for this home returns `paused`, a gateway call answers `409 host-paused`, and a server spawned for this home exits at its claim. For an already-connected second cockpit, its supervisor detects the pause record via its 30 s `host-server status` poll (at most 40 s including the 10 s SSH deadline when the machine answers; a failed poll waits for the next one), closes its tunnel, and enters `paused` so gateway calls answer `409 host-paused`. This holds past the retry interval, after a restart of the main server and for a second cockpit of the home. Only `hsq host start <id>` removes the record. |
| The SSH command that started the server is interrupted before the server listens | The remote `ensure` may die with it | A server that was already spawned continues and holds its own claim; the next `ensure` waits for it. If no server was spawned, or the server died before it listened, no claim is live and the next `ensure` spawns one. |
| The SSH command or the SSH session ends after the server started | Nothing | The server continues to run, because `ensure` starts it only by a method checked to survive: a user systemd unit with linger on, or a new session where logind does not end user processes. On a machine where neither holds, no server was started and the host is `cannot-persist`. |
| The user's last session ends (the tunnel drops) | Nothing | The same: with linger on, the user's systemd stays; with the second method, the process is not tied to a session. |
| The main server stops or restarts | Nothing stops the remote server | On a normal stop of the main server, the tunnel child ends with it (after a `SIGKILL` of the main server, its `ssh -N` child keeps running until its connection drops). Tasks on the host continue. After the restart the supervisor connects again. |
| The remote machine restarts | The machine | No server runs there. The next connect starts one. Tasks that ran there recover as on any server start. |
| The start claim is deleted or forged | — | Deleted: the server counts as unmanaged and the main server no longer stops it. Forged: a stop signals only the process whose process id and start token the live claim records, in phase `starting` or `running`. No lease is required, because a starting server has none yet. Only the remote user can write the store, and that user can signal the same processes without it, so a forged claim gives no new reach. |
| Tunnel child exits | A network break | The supervisor marks the host `unreachable` and retries with backoff. No remote process is touched. |

The start claim is a row in a `node:sqlite` store, decided in one write transaction, with
liveness from the recorded process. This spec adds no lock file with takeover rules.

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
| Appearance (theme, accent, density, width) on a host whose own saved appearance differs | The main server's value | The main server's value on every host. The host's own value is not read and not changed. |

One storage helper derives the host scope from the same value that sets the API base. No
component reads the path for it.

### Removed rule text

The roadmap is edited in the same change as this spec.

One row for each retired paragraph, list item and table row of
`2026-11-18-plugin-core-roadmap.md`. "The track" is its section *Track: remote execution*.

| Retired text | Disposition |
| --- | --- |
| The track: "A runner says which agent CLI runs. An execution host says where it runs…" | Moved to the same place, with "execution host" reworded to "host". |
| The track: "Two shapes give remote execution, and one does not exclude the other:" | Dropped because the owner chose one shape. |
| The track, list item "Several Squawk hosts…" | Moved to the track's paragraphs "The shape is decided…" and "The orchestrator MCP server…". |
| The track, list item "An execution host. One cockpit and one run store…" | Moved to the track's paragraph "The other shape… is not planned". |
| The track: "The plugin API does not give the second shape…" | Dropped because the second shape is not planned. |
| The track, list item "The worktree, the handoff file, the artifact directory and the temp directory are paths on it." | Dropped because the second shape is not planned. |
| The track, list item "The agent tools reach the run engine through a local socket." | Dropped because the second shape is not planned. |
| The track, list item "`hsq worker` accepts a loopback address only…" | Dropped because the second shape is not planned. |
| The track, list item "The proofs before a cleanup… read process ids and `/proc`." | Dropped because the second shape is not planned. |
| The track: "A text search at `259ec2f8c` on 2026-11-27 counts…" | Dropped because it sized the seam that is not planned. |
| The track: "The missing seam for the second shape is an execution host…" | Dropped because the seam is not planned. |
| The track, list item "A lint rule with a shrink-only list draws the line…" | Dropped because the seam is not planned. |
| The track, list item "The local host is the built-in implementation…" | Dropped because the seam is not planned. |
| The track, list item "Another kind of host registers through the plugin API…" | Dropped because the seam is not planned. |
| The track, list item "The run engine, the run store, the waits and the cockpit stay on the host that runs Squawk." | Dropped because the seam is not planned. |
| The track: "The hardest design problem of the second shape is a third outcome…" | Dropped because no run state changes in the chosen shape. |
| The track: "The track is not filed beyond the MCP server. Its first deliverable is a spec with a new measurement…" | Moved to this spec, which is that deliverable. |
| Open decisions, row "Which shape comes next after the MCP server…" | Moved to the same row, as decided, and to Decision 1. |
| Open decisions, row "How the cockpit reaches an execution host, and who may add one" | Moved to the same row, as decided, and to Decisions 2 and 5. |
| Open decisions, row "What a task does while its host is unreachable" | Moved to the same row, as decided, and to section 6. |
| Open decisions, row "Where the agent logins live for a remote task" | Moved to the same row, as decided, and to Decision 4. |

### Not applicable case tables

- **Transitions out, Resume cases:** no run state, exit, park or resume path changes. A task on
  a host is an ordinary task of that host's server.
- **Both ends:** no relationship between runs of different servers is added.
- **Tool-list kinds, Worktree cases:** unchanged.
