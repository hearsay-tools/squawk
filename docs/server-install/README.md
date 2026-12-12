# Remote access — host Squawk on a server

Paths `<config>`, `<state>`, `<data>` and `<cache>` refer to the
[resolved home roots](../migration.md#home-directories).

Use the interactive installer to run Squawk as a service. Choose a provider
below and follow its guide for prerequisites, login settings and deployment.
You can resume an interrupted installation.

```bash
npx -p @hearsay-tools/squawk hsq server-install   --platform <id>   # install
npx -p @hearsay-tools/squawk hsq server-deploy    --platform <id>   # redeploy a new version (reload the service)
npx -p @hearsay-tools/squawk hsq server-uninstall --platform <id>   # reverse it
```

## Available providers

| Guide and platform | Service and cockpit login | What install and redeploy check |
| --- | --- | --- |
| [Ubuntu / Debian](./ubuntu-vps.md) · `ubuntu-vps` | systemd and nginx. The htpasswd file stores a password hash. Configure HTTPS with Let's Encrypt. | Checks Squawk locally and expects a 401 challenge from nginx. Tests a login through local nginx only when the installer still has the credentials in memory. |
| [Ubuntu with your proxy](./ubuntu-vps.md#the-box-already-has-a-reverse-proxy-dokploy-coolify-caddy) · `ubuntu-vps --external-proxy` | systemd only. You provide HTTPS, authentication and credential storage. | Checks the service at its bind address, not your proxy. |
| [macOS + ngrok](./macosx-ngrok.md) · `macosx-ngrok` | launchd and an HTTPS tunnel. The private ngrok agent plist (`0600`) contains the Basic Auth username and password. | Looks for a public URL in ngrok’s local API. It does not test the public login. |

**After each install or redeploy**, check the login yourself. No local check
proves that the public route works.

- **HTTPS:** Open the public address in a private browser window. Check that the
  certificate is valid, that the cockpit requires a login and that you can sign in.
- **HTTP-only Ubuntu:** If you skipped Domain + SSL, there is no certificate to
  check. Confirm the login challenge locally. Set up HTTPS before sending your
  password over a public network.

> **Editing agent config and worktree setup remotely?** A remote cockpit keeps both read-only,
> because they persist commands the host runs. The host operator can allow it with
> `hsq remote-settings enable`; see [Remote settings administration](./remote-settings.md).

> **Several domains on one box?** `ubuntu-vps` can host multiple independent
> cockpits — add `--domain <host>` to install/deploy/uninstall a separate
> instance (its own port, nginx site, login and service). A new `--domain` never
> resumes the first install. See
> [Hosting several cockpits on one box](./ubuntu-vps.md#hosting-several-cockpits-on-one-box-multiple-domains).

## Dependencies

The installer checks for agent CLIs, `gh` and `git` on your login-shell PATH
and offers to install missing tools. Install the Antigravity CLI from
**Settings → Agents** instead. A remote cockpit requires
[`hsq remote-settings enable`](./remote-settings.md) for this change.

## One unit, every project

The autostart service runs Squawk as one unix user, and a cockpit serves that
user's **whole workspace** (`<config>/config.json`), not only the repo you
installed from. Hosting several repos therefore no longer needs one unit per
repo: install once, then add the rest — **Settings → Projects** in the cockpit,
or straight from an ssh session:

```bash
hsq projects                       # what this host serves
hsq projects add /srv/other-repo   # register another checkout
hsq projects remove other-repo     # registry entry only — the checkout stays
```

The CLI edits the registry file directly, so it works whether or not the
service is running; the cockpit picks the change up on the next page load.

To give each instance a separate registry, config and server state, use a
separate home. For example, set `Environment=HSQ_HOME=/srv/squawk-homes/shop`
in the systemd unit or set `HSQ_HOME` in the launchd environment. With only
`HSQ_HOME` set, a fresh home does **not** import projects from `~/.cezar`.
Set `CEZ_HOME` as well only to select a different migration source. See
[Custom homes and containers](../migration.md#custom-homes-and-containers).

## Upgrading an old installation

Use `hsq server-migrate --dry-run`, then `hsq server-migrate`, to move every
instance that shares an old home as one group, on Ubuntu and on macOS + ngrok. See the [migration guide](../migration.md#installed-servers)
for backups, health checks and rollback. Deploy and uninstall keep using the
names recorded for installations that have not migrated.

## Redeploying a new version

`server-deploy` restarts the installed service and repeats the provider checks.
**Pinning the CLI does not pin the service.** Before testing a [preview](../publishing.md#preview-channels),
check what the service launches: `ExecStart` in the systemd unit on Ubuntu or
`ProgramArguments` in the cockpit launchd plist on macOS.

- **Checkout:** Build the desired commit in the checkout the service uses, then redeploy.
- **npx:** The service resolves its own package specification. An unversioned
  command does not select the PR build just because the deploy CLI used that version.

Check the running version after restart. See the [Ubuntu](ubuntu-vps.md#updating--redeploying-a-new-version)
and [macOS](macosx-ngrok.md#updating--redeploying) guides for the restart steps.

---

Guides: **[Ubuntu / Debian VPS](./ubuntu-vps.md)** · **[macOS + ngrok](./macosx-ngrok.md)**
