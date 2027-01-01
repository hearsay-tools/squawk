# 0093. Ship new runners as plugins by default

**Status:** Accepted. [ADR 0094](0094-unbundle-omp.md) takes OMP out of the package.

## Context

Each bundled runner adds CLI discovery, login checks, protocol changes and release work to
Squawk. Users who never run that agent still receive its code. The public runner kit lets a
plugin register a runner without a separate execution path in core.

## Decision

Keep Claude Code, Codex, OpenCode, Pi and Antigravity bundled. Ship new runners as
installable plugins by default. A native CLI from the AI provider or a very popular runner
can be considered for bundling. Neither qualifies automatically. Record the exception in
an ADR with evidence of user benefit, maintenance cost and how the runner keeps Squawk
usable without its CLI or login.

Devin and GitHub Copilot ship together in `@hearsay-tools/squawk-plugin-acp`. Each adapter
owns its CLI flags, login detection and tool restrictions. Shared ACP code implements
protocol behavior without branching on runner names.

## Consequences

Users install the plugin once and sign in to each CLI separately. One unavailable CLI
must not prevent another runner from starting. Test plugins against current Squawk and
check released plugins against proposed Squawk changes. See [the runner kit](0070-load-host-folder-plugins-and-export-the-runner-kit.md)
and [installable plugins](0087-installable-plugins.md).
