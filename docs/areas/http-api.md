# HTTP API and contract (`packages/contract`, `packages/cezar/src/server/`)

Schema/route parity, versioning, and validator placement are enforced by `cez/server-declared-validator-schema`, `cez/contract-root-import`, `packages/cezar/src/server/contract-parity*.test.ts`, `packages/cezar/src/server/typed-bodies.test.ts`, and `packages/cezar/src/server/versioned-surface.test.ts`.

## Irreducible rules

- **Contract-first Hono discipline:** Define request/response Zod schemas in `packages/contract/src/` first; chain routes into family builders so `AppType` infers every route; validate JSON/params/query via `packages/cezar/src/server/validators.ts` middleware; return `{ error }` JSON on 4xx.
- **Fix drift at the source:** Never widen a contract schema to hide a handler/client disagreement. Use `as const` on literal discriminants so Hono does not widen them, prefer `z.discriminatedUnion` over optionalizing variant-required fields, and put shared shape constants in `packages/contract/src/` rather than duplicate shape-only 400 checks in handlers.
- **HTTP security boundaries (`ADR 0046`):**
  - Global `/api/*` `Host` + `Origin` guard prevents DNS rebinding and CSRF. Never match loopback `Host` with a naive `127.` prefix check outside `isLoopbackHostHeader`.
  - CORS is allowed ONLY on `/api/v1/health` (never other `/api/v1/*` routes). Because `/api/v1/health` is cross-origin readable, hosted mode must trim `repoRoot` and plugin paths and never emit raw plugin error strings.
  - Expose no HTTP route that installs, removes, enables, or disables a plugin.
- **Run checkout access (`ADR 0062`):** Resolve run file/git directories exclusively through `packages/cezar/src/server/run-checkout.ts` with an explicit checkout intent.
