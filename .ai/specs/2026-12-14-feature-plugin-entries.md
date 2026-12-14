# Use public plugin entries for bundled routes and contract schemas
Status: active

## Goal

Move the other 11 bundled features onto the public plugin entries for kit exports and contract schemas (hearsay-tools/squawk#5353). Remove 76 kit and 175 contract rows from `cez/feature-folder-escape`. Keep default routes, responses and launch prompts unchanged. Reduce the list from 684 rows to at most 433. Expect 431 when the route kit also replaces two imports of `server/server-types.ts`.

## Out of scope

Leave the 426 core module rows (424 after the two route cleanups) for feature-specific kit designs. Keep the seven other package rows: `@modelcontextprotocol/sdk` in `mcp` and `ws` in `preview`. Do not make a second bundled feature load from outside the product. Moving a feature's schemas out of `packages/contract` waits for its cockpit view to move in [roadmap step 6](2026-11-18-plugin-core-roadmap.md). Do not add npm or git installs, change host trust or promise API stability ([ADR 0070](../../docs/adr/0070-load-host-folder-plugins-and-export-the-runner-kit.md)).

## Done when

- Outcome: no bundled feature imports `plugin/index.ts` by relative path, `zod`, `hono`, `server/validators.ts` or `@open-mercato/cezar-contract*`. Default installs keep the same routes, responses and launch prompts.
- Proof: at most 433 lint rows remain, none for the sweep or contract. `feature-copy-out.test.ts` proves that a host-folder plugin with no `node_modules` ancestor validates with a contract schema from the release tarball. ADR 0081 records the rule, `docs/plugins.md` describes the entries and the roadmap reports final lint and complete Squeal selection counts. All eight child issues are closed and this spec is `Status: done`.
- Failure: `cez/contract-root-import` rejects a value import from `@hearsay-tools/squawk/plugin/contract`. In source and `dist/`, `resolve-hook.ts` and `cez/feature-folder-escape` reject subpaths outside the bundle-complete allowlist before load. `inline-contract.mjs` fails the build if an emitted import fails to link or if `dist/contract/index.js` lacks any runtime export of an allowed module. This includes exports used only by host plugins.

## Decisions

The owner approved these decisions on 2026-12-14.

### Extend the feature kit only with a consumer

Import registration types and `z` from `@hearsay-tools/squawk/plugin`. Keep Hono out of this entry. Use `@hearsay-tools/squawk/plugin/feature` for `createProjectRoutes()` and `queryZodValidator`. Add the following exports there, each with at least one bundled feature that uses it in the same PR:

- Route factories: `createWorkspaceRoutes()` and `createSessionRoutes()`. Never export the `Hono` constructor.
- Body and parameter validators: `jsonZodValidator` and `paramZodValidator`.
- Handler types: `RouteContext` (`Context`), `ProjectRouteContext` (`Context<ProjectApiEnv>`), `SessionRouteContext` (`Context<SessionRouteEnv>`) and `RouteNext` (`Next`).

### Mirror contract modules through one public entry

Use `@hearsay-tools/squawk/plugin/contract/<module>` for values and types. Reserve `@hearsay-tools/squawk/plugin/contract` for `import type`. Extend `cez/contract-root-import` and `contract-owner-imports.test.ts` to require module subpaths for values.

Allow only **bundle-complete** modules: every runtime export of `packages/contract/src/<module>.ts` must be present in `dist/contract/index.js`. In both source and `dist/`, `resolve-hook.ts` and `cez/feature-folder-escape` check `<module>` against the same allowlist before load. Reject invalid names, traversal, `index`, `*.test` and `*.testkit`. Exclude `ask-schema`, `per-runner-optional-strings` and `utf8` in full. The bundle lacks `askContextSchema`, `perRunnerOptionalStrings` and `utf8Bytes`, respectively.

Resolve to the running copy. In source, Vitest and Squeal, map each allowed subpath directly to `packages/contract/src/<module>.ts`. This keeps unrelated schemas out of the test selection and avoids loading them at startup. In `dist/` and the release tarball, `resolve-hook.ts` and the `exports` map in `packages/cezar/package.json` point only allowed subpaths to the single inlined `dist/contract/index.js`.

At build time, `inline-contract.mjs` emits `dist/contract/<module>.d.ts` for each allowed module and links every emitted `dist/` importer of `@hearsay-tools/squawk/plugin/contract*` against the bundle. Host plugins live outside `dist/`, so linking alone cannot check their imports. Separately compare the full set of runtime exports of each allowed source module with the bundle. Fail the build on any missing name.

This entry serves bundled features until their cockpit views move and outside plugins that need shared domain types. It has no stability promise. In step 6, each feature's own schemas leave both `packages/contract` and the entry when its view moves.

### Keep reports local

Leave `features/reports/` untouched. It already has zero lint exceptions and defines its schemas in `features/reports/contract.ts` ([ADR 0080](../../docs/adr/0080-share-the-artifact-index-through-the-feature-kit.md)). Only the nine features listed in phase 2 use the interim entry. `jobs` and `mcp` have none.

### Reversibility

**Extends.** No stored state or database needs migration. Reverting restores the previous imports and package exports.

## Evidence

On `main` at `c2c57fa00` (2026-12-14), the 12 feature lists contain 684 rows covering 696 import sites. A row can cover more than one site. Phase targets count rows.

| Target | Rows | Breakdown |
| --- | ---: | --- |
| Kit sweep | 76 | 30 relative `plugin/index.ts`, 37 `zod`, 5 `hono`, 4 `server/validators.ts` |
| Contract | 175 | 178 sites in nine features, 35 distinct specifiers |
| Other packages | 7 | 4 SDK imports in `mcp`, 3 `ws` imports in `preview` |
| Core modules | 426 | Includes one `server/server-types.ts` row each in `automations` and `webhooks`, both replaced by the route kit |

Squeal baseline at the same commit: `squeal status --wait 60000 --json <path>` with `selection.complete: true`. Each count includes 130 browser e2e specs.

| Path under `packages/cezar/src/` | Selected test files |
| --- | ---: |
| `plugin/feature.ts` | 178 |
| `plugin/resolve-hook.ts` | 694 |
| `features/automations/index.ts` | 189 |
| `features/hosts/index.ts` | 194 |
| `features/jobs/command.ts` (folder floor) | 183 |

## Plan

### Phase 0 — Publish the spec

S0: merge this spec and plan (`Refs hearsay-tools/squawk#5353`) before implementation. Keep the epic open.

### Phase 1 — Extend the kit and sweep 11 features (684 → ≤ 608 rows)

- S1a (hearsay-tools/squawk#5355): extend `plugin/feature.ts`, add the structural check in `feature-folder-escape.test.ts` and migrate `activity`, `automations`, `conversations`, `hosts` and `webhooks`.
- S1b (hearsay-tools/squawk#5356): migrate `github`, `jobs`, `mcp`, `preview`, `pull-requests` and `workers`. These folders are disjoint from S1a and can move in parallel.

Exit on `main`: zero rows for relative `plugin/index.ts`, `zod`, `hono` or `server/validators.ts`. The `contract-parity.*.test.ts` suites, `npm run lint` and `npm run typecheck` pass.

### Phase 2 — Expose the contract and migrate 175 rows (≤ 608 → ≤ 433 rows)

S2a (hearsay-tools/squawk#5357, after S1a): implement mirrored subpaths and migrate `activity` (17 rows). Update `resolve-hook.ts`, `packages/cezar/package.json`, the owner-approved `tsconfig.json` and `vitest.config.ts`, and `mock-wire-evidence.config.mjs`. Cover the build and package in `inline-contract.mjs`, `pack-check.ts` and the closure and build testkits. Enforce the import rules in `feature-folder-escape.ts`, `contract-root-import.ts` and `contract-owner-imports.test.ts`.

Use the same bundle-complete allowlist for resolution and lint. Test rejection before load in source and `dist/`, including the three internal modules above. Test both `inline-contract.mjs` checks: an emitted importer that cannot link and a missing runtime export on an allowed subpath with no emitted importer must each fail the build.

After S2a, migrate the remaining eight folders:

| Slice | Issue | Features (rows) |
| --- | --- | --- |
| S2b | hearsay-tools/squawk#5358 | `automations` (32), `webhooks` (10) |
| S2c | hearsay-tools/squawk#5359 | `conversations` (29), `workers` (11) |
| S2d | hearsay-tools/squawk#5360 | `github` (19), `pull-requests` (18) |
| S2e | hearsay-tools/squawk#5361 | `hosts` (26), `preview` (13) |

Exit on `main`: zero rows for `@open-mercato/cezar-contract*` and at most 433 rows in total. `npm run build`, `npm run check:pack`, `npm run typecheck` and `npm run lint` pass.

### Phase 3 — Prove and document the entries

S3 (hearsay-tools/squawk#5362, after phase 2): extend `packages/cezar/test/e2e/feature-copy-out.test.ts`. From the release tarball, load `text-files` in `<config>/plugins/` with no `node_modules` ancestor. Validate its response with a schema from `@hearsay-tools/squawk/plugin/contract/<module>`.

Tighten the structural check below. Write `docs/adr/0081-expose-the-running-contract-through-mirrored-plugin-subpaths.md` and update [the plugin guide](../../docs/plugins.md). Repeat the complete Squeal selections above. Record the before and after counts and final lint totals in [the roadmap](2026-11-18-plugin-core-roadmap.md#after-step-5). Mark this spec `Status: done` in S3.

Exit on `main`: `npm run test:package` passes with the new proof. Check the documentation and confirm all eight children are closed before closing the epic.

### Structural checks

`npm run lint` checks feature imports against the known gaps in `packages/cezar/src/lint/feature-folder-escape/*.baseline.json`. Remove rows as imports move. In S1a, `packages/cezar/src/lint/feature-folder-escape.test.ts` tracks remaining sweep and contract rows across all 12 lists. In S3, require zero known gaps for the sweep and contract targets across all features and at most 433 rows overall.

## Case tables

None of the nine [template](TEMPLATE.md) tables apply. Import resolution changes no cross-run relationship, run state or exit, park or resume path, lock or ownership check, tool grant, worktree write, detached process or client state restore. It retires no rule text.

| Import or environment | Expected result |
| --- | --- |
| Allowed module in source, Vitest or Squeal | Resolve only `packages/contract/src/<module>.ts` for that subpath. |
| Allowed module in `dist/` or the tarball | Use the running `dist/contract/index.js` and the module's declarations. |
| Root `import type` | Accept it. Emit no runtime import. |
| Root value import | Fail `cez/contract-root-import`. |
| Subpath outside the allowlist, including `ask-schema`, `per-runner-optional-strings`, `utf8`, invalid names, traversal, `index`, `*.test` or `*.testkit` | `resolve-hook.ts` and `cez/feature-folder-escape` reject it before load in source and `dist/`. |
| An emitted importer requests a missing value | `inline-contract.mjs` fails the build when linking the importer. |
| An allowed module exports a runtime value missing from the bundle, even if only a host plugin uses it | `inline-contract.mjs` fails the build when checking all allowed subpaths. |
| Host plugin with no `node_modules` ancestor | Resolve the running host's schema and validate the response. |
