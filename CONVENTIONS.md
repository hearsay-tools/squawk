# Code conventions

Enforced conventions live in `.oxlintrc.json`, `packages/cezar/src/lint/` (73 `cez/*` AST rules + repository guards including `kebab-filenames` and 1,000-line `file-length` pins), `packages/*/tsconfig.json` (strict TS7 + Node-free `contract`/`api-client`), `packages/cezar/src/runs/ports-guard.test.ts`, `packages/cezar/src/runs/run-database.test.ts` (append-only `MIGRATIONS`), and `packages/cezar/src/boot.test.ts` (`seal()` allowlist). They are not restated here.

## Irreducible conventions

- **Reuse rule:** Build only what the ticket asks. Before adding a component, helper, Zod schema, registry, or dependency, look for one the repository already has and reuse it.
- **Formatting:** No standalone formatter config; match surrounding file style and satisfy `.oxlintrc.json`.
- **Unsent drafts:** Report unsent cockpit form or composer drafts through `useUnsentDraft` (`packages/web/src/lib/version-reload.ts`) so version-reload prompts never drop user input.
- **Scripts vs CI guards:** Put cross-workspace tasks in `scripts/*.mjs` (tested by `scripts/*.test.mjs`) and CI/repo guards in `.github/scripts/*.cjs` (tested by `.github/scripts/*.test.cjs`).
- **Testing fixtures:** Reuse domain fixtures from colocated `*.testkit.ts` / `*.testkit.tsx` files rather than duplicating mock builders.
