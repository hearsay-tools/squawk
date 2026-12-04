# Workflows (`packages/cezar/src/workflows/`)

Schema constraints (XOR fields, `onFail.retry` earlier-step checks, `timeoutMs` bounds, check-step rejections, and absence of `skillPath`) are enforced by Zod refinements and registry seal tests (`ADR 0069`).

## Irreducible rules

- Built-in `quick-task` regenerates automatically if deleted.
- Workflow agent steps have no wall-clock timeout by default — only the 30-minute no-progress safeguard (paused during open waits) — whereas standalone runner calls keep the 30-minute wall-clock default.
