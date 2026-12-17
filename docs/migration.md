# Move from Cezarion to Squawk

Use `hsq` from `@hearsay-tools/squawk`. The current release no longer ships
`cez`, `cezarion`, forwarding packages or migration commands. Replace `CEZ_*`
settings with `HSQ_*` and change live task markers to `HSQ:`. Boot reports
ignored names, not values. An old home setting without a replacement or a
hosted pin without `HSQ_REMOTE=1` can block startup. Replace flat project
bookmarks with links copied from the cockpit under `/p/<project-id>/`.

If you skipped the migration release, use the **published 0.19.0 CLI** below
before starting the new version. Run it outside a checkout with a local `hsq`
binary. Confirm the version with `npx -p @hearsay-tools/squawk@0.19.0 hsq --version`.
Back up the home and each project's `.ai` directory first. Never run two
versions against the same data at once. If your home and projects have already
moved, do not move them again.

## Inspect and migrate a local install

For [installed servers](#installed-servers), use the group command instead.
Quit all local cockpits and stop active sessions. As the account that owns the
home, check [custom paths](#custom-homes-and-containers), then run:

```sh
npx -p @hearsay-tools/squawk@0.19.0 hsq migrate --dry-run
npx -p @hearsay-tools/squawk@0.19.0 hsq migrate
```

Check the source, target roots, backup and deferred accounts in the plan
before applying it. Resolve conflicts and retry with the pinned CLI. Keep
the source and backups until you have verified settings, accounts and runs.

## Home directories

Squawk finds these directories without a config file. In this documentation,
`<config>`, `<state>`, `<data>`, `<cache>` and `<runtime>` mean the resolved roots
in this table. They are path placeholders, not shell variables.

| Root | Contents | Linux default | macOS default | Windows default |
| --- | --- | --- | --- | --- |
| config | Registry and settings, accounts, remote grants, tracker connections, install marker | `~/.config/hearsay-squawk` | `~/Library/Application Support/Hearsay Squawk/config` | `%APPDATA%\Hearsay Squawk` |
| state | UI state, server records, backups, update recovery, window and connection state left by the former desktop app | `~/.local/state/hearsay-squawk` | `~/Library/Application Support/Hearsay Squawk/state` | `%LOCALAPPDATA%\Hearsay Squawk\state` |
| data | Managed versions and launchers, copied account directories, browser profiles left by the former desktop app on Linux/Windows | `~/.local/share/hearsay-squawk` | `~/Library/Application Support/Hearsay Squawk/data` | `%LOCALAPPDATA%\Hearsay Squawk\data` |
| cache | Dry-run caches and retained legacy skill clones | `~/.cache/hearsay-squawk` | `~/Library/Caches/Hearsay Squawk` | `%LOCALAPPDATA%\Hearsay Squawk\cache` |
| runtime | Sockets and temporary runtime files | `$XDG_RUNTIME_DIR/hearsay-squawk`, else `<state>/run` | `$TMPDIR/hearsay-squawk`, else `/tmp/hearsay-squawk` | `%LOCALAPPDATA%\Hearsay Squawk\run` |

Linux honors absolute `XDG_CONFIG_HOME`, `XDG_STATE_HOME`, `XDG_DATA_HOME` and
`XDG_CACHE_HOME` overrides. Windows honors `APPDATA` and `LOCALAPPDATA`.
Cockpit leases stay under `<config>/.locks/cockpits/`. Short write locks and
version logs use each file's config or state root.

The pinned CLI copies recognized files and leaves `MOVED.json` in the old
home. Its archive under `<state>/backups/` excludes managed versions,
launchers, caches and temporary files. Unknown files stay at the source.

## Project folders

Stop all writers, including headless tasks. In each project root, check that
`npx` selects 0.19.0 and run:

```sh
npx -p @hearsay-tools/squawk@0.19.0 hsq migrate-project --dry-run
npx -p @hearsay-tools/squawk@0.19.0 hsq migrate-project
```

Review conflicting files instead of overwriting them. Run and commit the
printed `git mv` commands for tracked workflows, skills and context. Squawk
reads project state from `.ai/squawk/` only. It does not move an old project
at startup. Do not rename or delete `.ai/cezar/` by hand: 0.19.0 can leave
worktrees, handoffs and scratch files there for tasks you can still continue.
Keep those recorded paths intact.

## Custom homes and containers

With no overrides, the pinned tool copies `~/.cezar` to the platform roots.
For a custom source, set `CEZ_HOME` **only for the pinned CLI**. Set `HSQ_HOME`
to the desired root containing `config/`, `state/`, `data/`, `cache/` and `run/`.
For example, to migrate in place:

```sh
export HSQ_HOME=/srv/squawk-home
CEZ_HOME="$HSQ_HOME" npx -p @hearsay-tools/squawk@0.19.0 hsq migrate --dry-run
CEZ_HOME="$HSQ_HOME" npx -p @hearsay-tools/squawk@0.19.0 hsq migrate
unset CEZ_HOME
```

Keep `HSQ_HOME` for a custom target. For the default platform layout unset
both variables. Mount all persistent roots in containers and migrate under
the service account with the same mounts.

## Installed servers

Before upgrading, run the pinned tool as the service user on the server.
Migrate all instances sharing the home as one group. Check the planned
services, launch commands, environment and sites before proceeding:

```sh
npx -p @hearsay-tools/squawk@0.19.0 hsq server-migrate --dry-run
npx -p @hearsay-tools/squawk@0.19.0 hsq server-migrate
```

The plan lists units, sites, files and environment lines. The command stops the
group, stages the home once, installs replacement services on the same ports,
and checks every instance before commit. Staged cockpits are read-only. The
installer prints privileged commands and uses its normal sudo-or-paste flow.

| Old artifact | New artifact |
| --- | --- |
| `cezar[-<slug>].service` | `hearsay-squawk[-<slug>].service` |
| nginx site `cezar[-<slug>]` | `hearsay-squawk[-<slug>]` |
| `/etc/cezar/htpasswd[-<slug>]` | `/etc/hearsay-squawk/htpasswd[-<slug>]` |
| `ai.cezar.cockpit`, `ai.cezar.ngrok` launchd labels | `tools.hearsay.squawk.cockpit`, `tools.hearsay.squawk.ngrok` |

Owned nginx sites retain TLS listeners, certificates, redirects and operator
edits; only the site name and password-file path change. The public URL must
pass its health check. External-proxy installs move only their service and
keep the bind-address check; the operator's proxy stays untouched. Foreign
destination files cause a refusal. Deploy and uninstall continue to use
recorded names for old installs.

If a check fails, the tool attempts to restore the group. Keep the rollback
journal and backups. Correct the reported error and repeat the pinned command
before upgrading. Verify each restored service yourself. Before launching the
new version, point the services at `hsq`, set `HSQ_REMOTE=1`, replace custom
home settings and remove old variables. Verify authentication, health and
hosted restrictions on each instance.

See the [Ubuntu guide](server-install/ubuntu-vps.md) and
[macOS guide](server-install/macosx-ngrok.md) for platform details.

## Rollback

Stop new instances before restoring old services and data from backup. The
old home is a snapshot. Reconcile later changes before reverting. Never run
old and new services on the same ports.

## Runner-native skills

Skills now come from the selected runner's own list for the task's account and folder.
Use the runner's own skill tools or track its native project folders. Squawk no longer
reads its former skill-source folders, fetches team repositories, installs worktree
copies or injects playbook bodies.

Existing `config.json` files with `skillsRepos` still load; that unknown key is ignored.
Existing `ui-state.json` files with `disabledTeamSkills` also load with that key ignored.
No replacement setting is required. `lastTask` and `recentSources` retain skill ids only;
a duplicate id in a restored picker offers both entries. Saved run steps can retain a
picked `skillPath`, while workflow files and automation definitions carry ids only.
An old saved reference that is absent or ambiguous in the runner's list fails before a
model call when its step opens.

At the next step open or Continue, Squawk cleans an old task worktree before listing
skills. It removes only unchanged entries recorded by its old installer and its owned
ignore files. Changed, unrecorded or unverifiable content stays. Kept recorded copies
remain excluded from git. Cleanup saves records last, so a crash leaves a repeatable
pass. A failure keeps records for retry and reports a nonblocking note. A worktree
without records is untouched, and the main checkout is never cleaned.

Leftover team-skill clones in the user cache stay on disk. Squawk no longer reads or
refreshes them. Removing those clones is outside this migration.
