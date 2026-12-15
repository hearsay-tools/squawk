# Expose the running contract through mirrored plugin subpaths

## Context

Squawk inlines the private `@open-mercato/cezar-contract` package into the release. Neither
bundled features nor host plugins can rely on finding that package by name. A host plugin may
have no `node_modules` ancestor. Copying schemas into feature folders now would leave 90
schemas to maintain in two places while the cockpit still uses the contract (hearsay-tools/squawk#5353).

## Decision

- Import values and types from `@hearsay-tools/squawk/plugin/contract/<module>`. Reserve
  `@hearsay-tools/squawk/plugin/contract` for `import type`. `cez/contract-root-import` rejects
  root value imports in the repository directories listed in `SCANNED`.
  `contract-owner-imports.test.ts` also checks that Squawk and contract sources import
  re-exported values from their defining modules. Neither check scans external host plugin
  folders. For those plugins, using module subpaths for values is guidance.
- `resolve-hook.ts` and `cez/feature-folder-escape` share the [allowlist](../../packages/cezar/src/plugin/contract-modules.ts).
  Its 89 modules are **bundle-complete**: every runtime export exists in `dist/contract/index.js`.
  Reject unlisted subpaths before load in source and `dist/`, including invalid names, traversal,
  `index`, `*.test` and `*.testkit`. Exclude `ask-schema`, `per-runner-optional-strings` and
  `utf8` in full because the bundle lacks some of their exports.
- In source, Vitest and Squeal, resolve each module directly to `packages/contract/src/<module>.ts`.
  This keeps unrelated schemas out of startup and Squeal test selection. In `dist/` and the
  release tarball, the hook and package exports use one inlined `dist/contract/index.js` with
  separate `dist/contract/<module>.d.ts` declarations.
- At build time, `inline-contract.mjs` emits the declarations and checks that every emitted
  contract importer links to the bundle. Host plugins are outside the build, so it also checks
  every allowed module's runtime exports against the bundle, even names no bundled feature uses.

## Consequences and recovery

Plugins use the running host's contract without installing a copy. The entry has no stability
promise ([ADR 0070](0070-load-host-folder-plugins-and-export-the-runner-kit.md)). In
[step 6](../../.ai/specs/2026-11-18-plugin-core-roadmap.md#step-6-cockpit-slots), each feature's
own schemas leave both `packages/contract` and this entry when its cockpit view moves. Reports
keeps its local `features/reports/contract.ts` ([ADR 0080](0080-share-the-artifact-index-through-the-feature-kit.md)).

Until step 6, the 12 bundled feature lists for `cez/feature-folder-escape` must contain zero
kit rows and zero private contract rows. `feature-folder-escape.test.ts` caps the combined
baseline at 433 rows. We measured 431 rows at `1a62ebb29`.

This extends the plugin API only. To roll back, remove or adapt host plugins that use the new
entries and revert the imports and package exports together. No stored state or database needs
migration.
