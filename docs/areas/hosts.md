# Remote hosts (`packages/cezar/src/features/hosts/`)

Feature isolation and contract parity are enforced by `cez/bundled-feature-import`, `cez/no-json-stringify-shell`, and `packages/cezar/src/server/contract-parity.hosts.test.ts`. See also [ADR 0077](../adr/0077-run-remote-tasks-on-full-squawk-servers-behind-a-gateway.md).

## Irreducible rules

- **Zero credentials cross hosts:** Gateway forwarding uses an explicit header allowlist (never `origin`, `cookie`, or `authorization`). SSH invocations must always pass `ForwardAgent=no`, `SetEnv=_=`, `BatchMode=yes`, and scrubbed environments.
- **Single tunnel admission & root directory reader:** Resolve connected host tunnels only through `features/hosts/admission.ts` (`resolveConnectedHostTunnel`), and read root `/api/v1/hosts` in the cockpit only through `packages/web/src/api/hosts.ts`.
- **Admin field privacy:** Keep `reason`, `sshAlias`, `port`, `installId`, `addedAt`, and `sshSuggestions` gated behind `settingsAdmin`.
- **Pause & lifecycle ownership:** Remote pause state lives ONLY in remote `<state>/host-server.db`, never in `<config>/hosts.json`. Main server exit never stops a remote host server, and a paused host is never auto-restarted.
- **Zero-config idle cost:** When `hosts.json` is absent or empty, spawn no processes, timers, or events. Always re-read `hosts.json` before acting (multi-cockpit sync).
- **Run-on draft handoff:** Clear the root draft only after the target host `localStorage` write succeeds and only if unchanged; root never reads host storage directly. Gate `useOnHostRecover` callers on `isHostConnectionError`. Known external limits: `repoIdentity` cannot reconcile differing SSH aliases/HTTPS-vs-SSH paths/case folding, and full-page handoff drops active dictation or in-flight `FileReader` reads.
