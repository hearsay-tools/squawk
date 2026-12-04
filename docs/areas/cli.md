# CLI entry and subcommands (`packages/cezar/src/`)

CLI registration, environment reading, and valid `hsq` verbs are enforced by `packages/cezar/src/boot.test.ts`, `packages/cezar/src/cli-references.test.ts`, `cez/product-env-read`, `cez/undocumented-env-name`, and `cez/home-boundary`.

## Irreducible rules

- **`serve` boot order:** Bind the HTTP listener first, construct the boot `RunManager` with the bound cockpit origin, call `recover()`, and then start serving — so recovered runs receive `HSQ_COCKPIT_URL`.
- **Cold vs runtime commands:** Cold commands (`runtimeMode: false`, e.g. `--version`, `--help`) must not prepare the user home, open stores, or load plugins/runners (`bootColdCli()` vs `bootRuntime()`).
- **Host plugin trust:** Host-folder plugins run in-process with full operator privileges (`ADR 0070`); expose no CLI or HTTP install/remove command before a trust gate exists.
- **Stripped home env in task children:** Task commands and agent children never receive `HSQ_HOME` or `CEZ_HOME`, even under `HSQ_AGENT_ENV_FULL=1` or `HSQ_ENV_PASSTHROUGH`.
- **Gitignore coverage:** Whenever a new state file is added under `.ai/squawk/`, update `ensureDataGitignore` so project repos stay clean.
- **Admission re-check:** CLI writers that cross an `await` must re-check project migration admission before writing.
- **Shell quoting in agent invocations:** When invoking `hsq task start` or `hsq task send` with multiline or backtick text, pass `--task-file - <<'EOF'` rather than double-quoted shell strings.
