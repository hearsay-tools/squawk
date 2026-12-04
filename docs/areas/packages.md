# Workspace packages and boundaries

Cross-package relative imports, non-test service imports of `api-client`, contract root value imports, layer boundaries, and strict workspace dependencies are enforced by `cez/package-boundary-import`, `cez/contract-root-import`, `cez/layer-import`, `packages/*/tsconfig.json` (`types: []` makes `node:*` a compile error in `contract` and `api-client`), and pnpm strict `node_modules`.

## Irreducible rules

- **Bundling note:** `inline-contract.mjs` stays until `@open-mercato/cezar-contract` is published or no longer imported as a runtime value. Keep the CLI inside `packages/cezar` rather than splitting a fifth package.
- **TypeScript 7 parser rule:** TypeScript 7 (native port) exposes no JS compiler API. Use `@babel/parser` for AST codemods and guards; never add a second JS/TS parser or older TypeScript package.
- **Moving a source file:** Run `node scripts/readers.mjs --moved <old> <new>` to find pinned JSON baselines and readers, and also check directory-keyed guards (`layers.json`, `squeal.config.json`, `auto-merge/check.mjs`).
- **Import-reach citations:** When citing `node scripts/import-reach.mjs` counts in plans or briefs, quote both the commit SHA and the exact command.
