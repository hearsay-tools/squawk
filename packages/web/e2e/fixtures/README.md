# E2E checked-in fixtures (`packages/web/e2e/fixtures/`)

Provenance for binary and NDJSON fixtures used by browser E2E specs:

- `thread-run.ndjson`, `thread-run.record.json`, `thread-run-images/`: captured real transcript fixture with inline image attachments for thread-rendering and media specs. The trailing `TodoWrite` / `verify` synthetic extension exercises plan/todo dock rendering alongside live transcript events.
- `subagents-run.ndjson`: captured nested subagent transcript fixture for the agents dock and subagent replay specs.
- `catalogs/skills/{catalog-check,catalog-plan}.md` and `catalogs/workflows/catalog-review.yaml`: live test fixtures consumed by `scripts/e2e-lanes.test.mjs` and `test-env-launcher.test.ts` (do not delete).
