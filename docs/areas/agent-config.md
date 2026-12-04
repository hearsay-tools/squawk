# Agent config files (`packages/cezar/src/agent-config/`)

Worktree seed writes follow `cez/worktree-write-outside-manifest` and [ADR 0055](../adr/0055-grant-remote-settings-administration-from-the-host.md).

## Irreducible rules

- **`settingsAdmin` security boundary:** `settingsAdmin` closes a hooks-based RCE path. Every write (`PUT /api/v1/agent-config/:id`) must return 409 when `capabilities().settingsAdmin` is false; address files only by catalog id (never raw paths). No HTTP route may write the `settingsAdmin` switch, infer it from network interfaces, or widen it to non-loopback.
- **Byte-exact round-trip:** Never re-serialize an opened vendor config file.
- **Vendor path isolation:** Keep vendor config-file paths and precedence notes exclusively in `packages/cezar/src/runners/<id>/config-files.ts`, dated to the inspected CLI version.
