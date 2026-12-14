# Deliver the shared feature kit
Status: active

## Goal

Deliver the [feature kit](2026-12-14-feature-kit.md) for hearsay-tools/squawk#5342. Keep the default install working at each merge. Paths below start in `packages/cezar/` unless stated otherwise.

## Plan

1. **Artifact index.** Test an old completed cache, partial scans, retry, deletion, restart and a mixed group. Move storage and reconciliation from `src/features/reports/reports-index.ts` into `src/runs/artifact-index.ts` and `artifact-rows.ts`. Update the database, persistence port, schema readers and task-end caller. Switch the existing consumer to filter before grouping in this slice. Never land an all-file writer with an HTML-only assumption in the reader. Check rollback on a disposable database.
2. **Public kit and reports.** Add `src/plugin/feature.ts`, resolve-hook allowlist, package exports, pack checks and source/test aliases together with the first consumer. Test identity and rejection of unknown subpaths. Move tests out of reports. Inject registration from tests rather than importing a feature from a shared testkit. Check route type parity, invalid input, search, pagination, live demand and settlement. No direct imports of Hono, Zod, the contract package or private modules in the folder.
3. **Folder rule.** Reuse the runner analysis for feature imports, exports, dynamic paths and packages. Register the rule and stale checks under `src/lint/` and in the root lint config. Test escapes, duplicate and stale entries, missing lists and growth. Land an empty reports list and eleven shrink-only lists after step 2. Do not relax runner checks.
4. **External proof.** Extend the release test support under `test/e2e/`. Install a tarball separately from the isolated home. Assert no ancestor `node_modules`. With bundled reports removed, first load only a test plugin that lists non-HTML files using the kit. Then copy `dist/features/reports/` unchanged, assert host origin and check the project reports route. Compare with the default install. Bound startup and clean up even on failure.
5. **Live proof and record.** Run a real task in an isolated host with only the external copy of reports. Publish HTML and check the open page updates without reload. Record the task, observed result and screenshot. Update `docs/plugins.md`, an ADR and the roadmap. Mark the spec done after verification and child closure. Remove this plan and its link on completion.

## Evidence

Before and after the move, record the commit and complete Squeal selections for `src/plugin/resolve-hook.ts`, `src/plugin/feature.ts` (new), `src/features/reports/` and `src/features/jobs/command.ts`. A missing file is not a zero count. Follow [roadmap rule 5](2026-11-18-plugin-core-roadmap.md#rules-for-every-step). Run static checks, then independent review and Squeal verification on the same commit before pushing. The owner merges changes to gates and protected files.
