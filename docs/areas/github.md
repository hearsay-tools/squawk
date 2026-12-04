# GitHub integration and PR waits (`packages/cezar/src/features/github/`)

Feature isolation follows `cez/bundled-feature-import` and [ADR 0074](../adr/0074-put-the-git-forge-behind-the-plugin-api.md).

## Irreducible rules

- **Graceful degradation:** Missing `gh`, missing remote, or offline state returns `{ available: false, reason }` and never throws; `createDraftPr` never throws.
- **Shared request gate:** Route all GitHub polling (`ci-wait`, `automations` poller, merged-PR sweep) through `core/github-request-gate.ts`.
- **External forge contract:** Core code must work with any forge implementing only the required `ForgeDriver` members. `/api/v1/health` exposes only the boot project's forge; the cockpit reads per-project forge state from `GET /api/v1/projects`.
- **GitHub API semantics:** HTTP 429 and HTTP 403 containing `rate limit` pause polling without counting as failures; plain 403 is an access error. Required PR checks come from GitHub's `isRequired` flag, never hardcoded check names. Auto-merge never overrides branch protection or rulesets.
