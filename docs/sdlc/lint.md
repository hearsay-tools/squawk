# Repository lint rules (`npm run lint`)

Every enabled rule lives in `.oxlintrc.json`, `packages/cezar/src/lint/plugin.ts` (73 `cez/*` AST rules), and `packages/cezar/src/lint/run.ts` (repository checks: stale baselines, `layers.json`, `product-env`, `file-length` 1,000-line pins, `kebab-filenames`, `design-guardian-css`, external test home, wait discipline). Rules are not duplicated as a catalog here.

## Designing new safety guards

- Prefer `#private` fields, narrow TypeScript types, or single-owner APIs over AST scanners whenever the language can make the bad state unrepresentable.
- Keep AST guards narrow and static: ban a concrete syntax pattern (plus reasoned annotation if needed) rather than creeping into ad-hoc value-flow analysis one bypass at a time.
- Scripts that parse JS/TS/YAML should use `@babel/parser` or the `yaml` CST rather than line regexes; any hand-written Markdown or shell reader must state its handled and excluded edge cases before implementation.

## Adding a `cez/*` AST rule

1. Implement `AstRule` in `packages/cezar/src/lint/<rule-name>.ts` (include a qualified issue citation or `AGENTS.md` in every diagnostic message).
2. Register it in `packages/cezar/src/lint/plugin.ts` and enable `"cez/<rule-name>": "error"` in `.oxlintrc.json`.
3. Add a violation fixture (`VIOLATIONS`) and approved fixture (`APPROVED`) in `packages/cezar/src/lint/plugin.test.ts`, plus focused cases in `packages/cezar/src/lint/ast-rules.test.ts` (or a dedicated `*.test.ts`).
4. For repo-wide checks (e.g., stale baseline detection or filesystem checks), wire them into `packages/cezar/src/lint/run.ts`.
5. Ensure the new gate file is covered by `.ai/skills/auto-merge/check.mjs` (`NEVER`) and `squeal.config.json` `inputs` (`packages/cezar/src/lint/**` is already covered).
6. Check lint latency with `packages/cezar/src/lint/profile-lint.ts` and avoid `WeakMap` inside oxlint JS visitors.

## Intentionally disabled built-in rules

Three oxlint built-in rules stay off by choice: `no-control-regex` (ANSI/terminal strip regexes are intentional), `unicorn/no-useless-spread` (defensive copies), and `typescript/no-this-alias` (rare callback captures).
