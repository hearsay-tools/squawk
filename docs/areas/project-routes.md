# Project-scoped routes and project state migration

Route parity and `/api/v1` versioning are enforced by `packages/cezar/src/server/route-parity.test.ts` and `packages/cezar/src/server/versioned-surface.test.ts`.

## Irreducible rules

- **Single path resolver:** Always derive `.ai/squawk` / `.ai/cezar` directories through `projectPaths(root)` (`packages/cezar/src/project-paths.ts`); never hardcode `.ai/cezar` or `.ai/squawk` in callers.
- **Admission fence:** Every project-scoped route must pass through `withProjectAdmission` so a project mid-migration never accepts concurrent writes.
- **Untrusted journal security boundary:** `.ai/squawk-migration.json` lives inside the repo and may be committed by an untrusted repository; preserve path containment, regular-file/no-symlink checks, and `git ls-files` rejection. Keep the moved marker inside `<git common dir>` so a repo cannot forge it.
- **Owner-approved warm-up default:** `warmAll` is default-on (`HSQ_PROJECT_WARMUP=0` disables it) so registered projects recover automatically at server start even when unopened.
- **External limit:** Claude Code keys session history by cwd, so moving a worktree starts fresh Claude session history; project migration is offline/start-only, never online while served.
