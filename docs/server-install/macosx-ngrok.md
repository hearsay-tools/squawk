# Remote access — macOS + ngrok

Expose a Squawk cockpit running on your **Mac** to the internet through an
[ngrok](https://ngrok.com) tunnel — no ports to open, no TLS to manage.

**How it's wired:** Squawk runs locally on the Mac. **ngrok** is the public
front (in place of nginx+certbot): it provides the public HTTPS URL, and its
built-in `--basic-auth` is the identity gate (the htpasswd equivalent). A
**launchd** agent keeps the tunnel up and restarts it on login (the systemd
equivalent).

```
  internet ──HTTPS──► ngrok tunnel ──►  Squawk (localhost:4321)
                      --basic-auth              launchd agent
```

---

## Prerequisites

- macOS with [Homebrew](https://brew.sh).
- An [ngrok account](https://dashboard.ngrok.com) and its **authtoken**.
- A **reserved domain** on ngrok (recommended, so the URL is stable) — optional;
  without one you get an ephemeral URL.
- At least one logged-in agent CLI — `claude`, `codex`, or OpenCode (experimental). Or
  install the Antigravity CLI later from **Settings → Agents**, after
  [`hsq remote-settings enable`](./remote-settings.md), and sign in there with a Google account.

---

## Install

```bash
npx -p @hearsay-tools/squawk hsq server-install --platform macosx-ngrok
```

### What each step does

| Step | What happens |
|------|--------------|
| **Dependencies** | Detects the agent CLIs / `gh` / `git`; offers to `brew install` the missing ones. |
| **ngrok tunnel** | Installs ngrok if needed, saves your **authtoken** (passed via the environment, never on a command line `ps` could read), and configures the tunnel to the cockpit port with **`--basic-auth`** (username + password) and, if provided, your **reserved domain**. The agent plist embeds those credentials, so it is written `0600`. |
| **Autostart** | Installs the cockpit and tunnel **launchd** agents (`~/Library/LaunchAgents/tools.hearsay.squawk.cockpit.plist` and `tools.hearsay.squawk.ngrok.plist`) with `RunAtLoad` + `KeepAlive`. |
| **Verify** | Looks for a public URL in the local ngrok API. A missing URL produces a warning. This does not test Basic Auth. |

Old installs keep `ai.cezar.cockpit` and `ai.cezar.ngrok` until migration.
Until then the cockpit and every command keep the old home and print one
notice to run `hsq server-migrate`. Run `hsq server-migrate --dry-run`, then
`hsq server-migrate`; see the [migration guide](../migration.md#installed-servers).
It stops the owned agents with `launchctl bootout`, moves the home, writes and
bootstraps the `tools.hearsay.squawk.*` agents and keeps each old plist as a
private `*.plist.migrated`. Its health check waits for the cockpit on its
loopback port, then for the ngrok tunnel (about 30 s). On any failure it
tries to restore the old plists and labels and rolls the home back. A plist it
cannot restore leaves that agent stopped and the rollback journal in place: fix
the reported error and re-run `hsq server-migrate`. A restored agent that fails
its start check is reported as a warning. Foreign plists
stay untouched, and a foreign destination plist causes a refusal. Uninstall
and deploy use the recorded label and path, including for pre-switch installs.
The macOS path is checked by unit tests with a fake `launchctl` only, not on a real Mac.

The **username + password** you set become the ngrok `--basic-auth`
credentials — what you type in the browser to reach the cockpit over the public
HTTPS URL. After install and redeploy, open that URL in a private browser
window. Confirm that it requires a login and that signing in opens Squawk.

---

## Updating / redeploying

Reload the public tunnel with the standardized command:

```bash
npx -p @hearsay-tools/squawk hsq server-deploy --platform macosx-ngrok
```

`server-deploy` restarts the Squawk cockpit and ngrok launchd agents and
checks the local ngrok API for a tunnel URL. When installed through npx,
it also clears the cached owned package build under `~/.npm/_npx` first so the
kickstart fetches the newly published version instead of re-execing the old
one. A checkout or global-bin agent needs no npx cache refresh. Check the
[service command](README.md#redeploying-a-new-version) and the running version
separately. The deploy CLI version does not select the server build.

To change the setup itself, the installer is idempotent:

```bash
npx -p @hearsay-tools/squawk hsq server-install --platform macosx-ngrok --reconfigure autostart
npx -p @hearsay-tools/squawk hsq server-install --platform macosx-ngrok --reinstall   # redo everything
```

---

## Uninstall

```bash
npx -p @hearsay-tools/squawk hsq server-uninstall --platform macosx-ngrok
```

Removes the launchd plist and the tunnel config Squawk **owns**. Shared tools
(ngrok, the agent CLIs, `gh`) are *listed* for manual removal, not deleted.

---

← Back to [Remote access overview](./README.md)
