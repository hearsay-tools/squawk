# Remote access (host Squawk on a server)

Squawk runs on `localhost` by default. Choose what you need to reach:

- **Open the cockpit from another device.** Put an authenticated HTTPS proxy
  or tunnel in front of it. [Compare providers and verification checks](server-install/README.md#available-providers),
  then follow the [Ubuntu / Debian](server-install/ubuntu-vps.md) or
  [macOS + ngrok](server-install/macosx-ngrok.md) guide. Verify the public login once
  HTTPS is configured.
- **Use an existing reverse proxy.** Choose the [service-only Ubuntu installation](server-install/ubuntu-vps.md#the-box-already-has-a-reverse-proxy-dokploy-coolify-caddy).
  **Your proxy must enforce authentication and HTTPS.** Do not expose the
  service port directly.
- **Connect an orchestrator** to the [MCP endpoint](#streamable-http-mcp-endpoint-apiv1mcp).
- **Run tasks on another machine** through [remote execution hosts](#remote-execution-hosts-hsq-host).
  The browser stays on the main cockpit.

A remote cockpit keeps Agent config, worktree setup and plugins read-only; to change them
remotely, see **[Remote settings administration](server-install/remote-settings.md)**.
A remote cockpit loads the [plugins](plugins.md) of its own server: the installed ones and
the ones in the server's `<config>/plugins/`. It installs, updates and removes a plugin only when
the host operator allows it with `hsq remote-settings enable`. A grant from before the upgrade allows
it too. Health sends no plugin paths.

## Streamable HTTP MCP endpoint (`/api/v1/mcp`)

Multi-host orchestrators can drive a hosted cockpit over Streamable HTTP at
`POST /api/v1/mcp` using host-managed bearer tokens (hearsay-tools/squawk#4402):

```bash
hsq mcp token create --name fleet --port 4321            # prints raw hsq_mcp_... token once
hsq mcp token create --name ci --port 4321 --project app # optional project scope
hsq mcp token list                                       # metadata only; never hashes or tokens
hsq mcp token revoke <id>                                # takes effect on next request
```

Tokens are stored per listen port as SHA-256 hashes in `<config>/mcp-tokens/<port>.json`
(mode `0600`) and are withdrawn automatically on `server-uninstall` and fresh installs on
that port. When no token is configured (and `HSQ_MCP_TOKEN` is unset), `/api/v1/mcp`
returns `404`.

- **Built-in `ubuntu-vps` nginx:** The generated vhost sets `auth_basic off;`,
  `proxy_buffering off;`, and `proxy_read_timeout 3600s;` on `location = /api/v1/mcp`
  while keeping HTTP Basic Auth on `/` and all other cockpit routes.
- **External TLS reverse proxies (Traefik, Caddy, custom nginx):** Always terminate TLS
  at the proxy, bypass Basic Auth **only** for exact path `/api/v1/mcp` so
  `Authorization: Bearer <token>` reaches Squawk, disable response buffering for SSE
  streaming (`proxy_buffering off` / `flush_interval -1`), and set a long read timeout
  (e.g. `3600s`) for `task_wait` calls. Keep proxy authentication enforced on every other
  path.

## Remote execution hosts (`hsq host`)

One Squawk cockpit can drive tasks on other machines over SSH without exposing their ports
(epic hearsay-tools/squawk#4536, [ADR 0077](adr/0077-run-remote-tasks-on-full-squawk-servers-behind-a-gateway.md)). Each remote machine runs a full hosted Squawk server on
loopback with its own run store, worktrees, agent CLI logins, Git credentials, and `gh` auth.
The main server installs its own Squawk version over SSH, opens a loopback tunnel (`ssh -N -L`),
and forwards API calls through its gateway; the browser stays on one origin and opens remote
projects under `/h/<hostId>/…`.

Open **Ground → Hosts**, **Manage hosts** in the project switch, or the host chip in the
bar. Each opens `/hosts` on the main server. **This server** counts as online. The other
rows are its saved connections, not the hosts those servers know about.

**Plugin authors:** Squawk now reserves `/hosts` and all paths below it. If a plugin
screen uses `/hosts` or `/hosts/…`, move the screen and its child paths to another
first segment, such as `/hosts-extra`. Update links to those screens.

With settings administration on the main server, use **Add a host** to type an SSH alias
or choose one from that server’s SSH config. **Edit** keeps the ID. Clear the port to let
Squawk detect it. **Try again** respects the connection cooldown and does not resume a
paused server. **Remove** forgets the connection, even offline. It leaves the remote
server, tasks and data alone. If a save loses its response, check the list before trying again.

Choose **Plugins** to [manage packages](plugins.md#change-plugins-on-a-connected-server) on one row.
The selected server must also grant settings administration for changes. Its operator runs
`hsq remote-settings enable --port <port>` on that server. Use the listen port shown in the
panel, not the SSH port or a port on the main server. This grants settings administration to
**everyone who can use that cockpit**, not just permission to change plugins. Use
`hsq remote-settings disable --port <port>` to withdraw the grant. It does not stop work already
accepted. An offline or incompatible server cannot accept a confirmation from Hosts.

The page shows administrators the In flight count, projects and CPU and memory use.
**Unknown** is not zero. **Container** marks a reading relative to a container limit.
The page requests readings every three seconds while visible and marks them stale at six
seconds. Sampling stops after ten seconds without a request. It does not enable or affect
load-aware scheduling. Like `/api/v1/workspace/resources`, the read-only
`/api/v1/workspace/capacity` endpoint is available to cockpit users. It returns aggregate
percentages or measurement states, scope and sample age only. Without settings
administration the Hosts page shows names and states only and does not request readings.

In **New task** on this server, search projects by project or host name. Copies with the
same Git remote share a row. If this server has a copy, select the project here and use
**Run on** to choose another host. Otherwise the row names the host. If several connected
hosts have the project, select one after you select the project. An offline host cannot take
new tasks. The picker can show its last known projects.

Without a known Git remote, each project has its own row. If one host has two checkouts of
the same repository, all its checkouts on all hosts have separate rows. A missing folder
does not count.

Choosing a host keeps the form, text and attachments on this page. The agent choices
reload from the selected checkout. Review the host on **Start** before you send the task.
If that host goes offline, Squawk does not switch to another. After starting a remote task,
use **Open task** in the notice to go to it.

The main server needs neither a local agent nor a project. In **Settings → Projects**, remove
the startup project once it has no live tasks or writes. Its files and task history stay on disk.
Restarting in that folder, even with `--repo`, does not register it again. **Add project** or
`hsq projects add` restores its original id. Adding a project does not redirect the running
server's default project address to it.

```bash
hsq host add <ssh-alias> [--id <id>] [--label <text>] [--port <n>]
hsq host test <id>                                       # run SSH bootstrap once and print each step
hsq host list                                            # list saved hosts and live states
hsq host stop <id>                                       # pause the host and stop its managed server
hsq host start <id>                                      # clear the pause record and reconnect
hsq host update <id> [--now]                             # replace a managed server with the main version
hsq host remove <id>
```

`hsq host update` keeps a pause: when you run `hsq host stop` before or during an update, the host
stays paused. An update that is interrupted can leave the host paused too; `hsq host start <id>`
starts it. The update refuses a host with a newer version, also with `--now`: update this server
instead. To run this server's older version on such a host on purpose, run `hsq host stop <id>` and
then `hsq host start <id>`. An older version may not open the tasks of a newer one.

**All hosts** combines this server and the hosts it connects to directly. A server with no
projects has no separate section in the picker. **All projects** shows just one server.
The radars on **Tower** and **In flight** include running and held tasks in the selected scope.
A task without a known stage appears on the dashed outer ring.

**Tower** on **All hosts** lists the decisions of every connected host in one list, and you answer
them there. A tag names the host of each. While a host is not connected, its last known decisions
stand last, take no answer and are not counted.

Adding, editing, or removing hosts from the cockpit requires `settingsAdmin`
([ADR 0055](adr/0055-grant-remote-settings-administration-from-the-host.md)). Remote servers run
in hosted mode (`HSQ_REMOTE=1`), so their own settings stay read-only unless granted on that
machine with `hsq remote-settings enable`.

---
