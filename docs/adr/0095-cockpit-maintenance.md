# 0095. Let the launcher restart and update one server

**Status:** Accepted design. See the [maintenance spec](../../.ai/specs/2027-01-01-cockpit-maintenance.md) for delivery order and acceptance.

## Context

A package change updates a shared home. It does not change the plugins in a
running server. Several servers can share that home. Even a healthy listener
on the expected port at the expected version can be the wrong process.
The server that stops also cannot reliably report its own replacement.

## Decision

Use Hosts for review and status. Bind one request to the named instance,
process generation, owner, permissions, exact build and plugin changes.
Recheck on execution. Let the foreground parent or registered service launcher
replace its own child. For managed SSH reuse the Hosts action queue and the
target's starter checks. A connection alone grants no control.

**Restart** preserves the exact artifact. A normal terminal launch gets a
foreground parent without service setup; version changes get an exact command.
Only a registered launcher may apply a reviewed service update. Verify Stable
by default, Nightly by selection or Dev by per-launcher unlock and selection.
Preserve pins. Keep managed follow on by default for strictly older, idle,
unpaused instances started by this server. They follow its verified build
only after commit, without receiving its Dev flag. Never silently replace
an equal-version artifact.

Exclude package writes across the home and close task admission on the
target before stopping. Wait for idle or cancel; no new force path. Keep
durable operation facts on the target. Commit only after private child proof,
fresh listener identity and saved-data checks. Report package activation
separately. Read status after a lost reply instead of repeating a write.

## Scope of amendments

| Decision | Change and limit |
| --- | --- |
| [0046](0046-guard-local-http-and-websocket-authority.md) | No change. Keep Host, Origin and WebSocket guards. Discovery is not authority. |
| [0055](0055-grant-remote-settings-administration-from-the-host.md) | Extend `settingsAdmin` to these cockpit maintenance actions. Existing grants apply. Through Hosts require both grants and explicit delegation for an independent launcher. Keep actual-port, hosted loopback and `localHandoff` limits. |
| [0077 §§2–4](0077-run-remote-tasks-on-full-squawk-servers-behind-a-gateway.md) | Permit narrowly versioned status and repair across a mismatch, not normal API traffic. Add managed same-build restart without takeover, downgrade or a second update policy. No remote commands of the caller's choice. |
| [0087](0087-installable-plugins.md) | The default foreground parent supervises the server, not plugin discovery. Keep package trust, digest checks, leases and compatibility rules. No new plugin setup at boot. |
| [0092 §6](0092-install-plugins-from-the-cockpit.md) | Let the operator request and verify restart instead of doing it by hand. No hot load. The narrow remote package exception belongs to Hosts, not this decision. Never serve remote plugin code through the gateway. |

[0051](0051-stage-and-verify-application-self-updates.md) stays retired. This
does not restore its npm replacement policy or routes.

## Considered options

- **Use Update for restart.** Matching versions can return without a restart. Changing builds to load a plugin would exceed the review.
- **Have the request handler install and relaunch.** Its exit loses the observer. A retry or a reused port could affect another process.
- **Require a service everywhere.** That removes zero-config terminal use. A second SSH updater would also compete with Hosts over pause and recovery.

## Consequences

Operators can distinguish a proven restart from a skipped plugin. A main
restart interrupts connections, not remote tasks. A failed follower has its
own result. Native service startup, process loss and crash recovery now need
separate evidence. Restore the previous verified build at most once, only
after proven trial exit and with compatible data and writers. Otherwise stop
for repair. A code revert cannot undo a migration or external effects.
