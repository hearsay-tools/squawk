# Repository lint

`npm run lint` runs the repository's own source rules (hearsay-tools/cezarion#2416). It is one
command, it fails closed, and it does not depend on which tests a change selects.

## What it runs

`packages/cezar/src/lint/run.ts` runs five parts and prints every problem as
`file:line:column rule: reason → owner`:

1. **oxlint** with the `cez` JS plugin (`packages/cezar/src/lint/plugin.ts`) over `packages/`.
   Every rule in `AST_RULES` visits oxlint's own syntax tree, the two wait rules and all former
   YAML rules included (hearsay-tools/squawk#3774).
   `.oxlintrc.json` keeps every category off and explicitly enables all `cez` rules and 93
   built-in correctness rules. The `typescript`, `unicorn` and `oxc` plugins are enabled.
2. **Stale entries**: an exemption, a reader-list entry or a baseline entry that no longer names
   a match fails, so the lists only shrink to what the code still needs.

3. **File length** (`file-length`, a runner check): every tracked non-test source file over 1,000 lines stays at or below its
   pin, `packages/cezar/src/file-length.baseline/<source path>.json` holding `{ "lines": N }`. Unpinned long
   files and grown pins fail. A local run lowers a pin, and deletes the pin of a file at or under the limit.
   To make room, move whole functions verbatim to a sibling module. Never join lines or squeeze
   statements to fit. Before you plan a change to a long file, print its lines left:
   `node packages/cezar/src/lint/file-length.ts headroom <path>...`. The command measures a file under
   a test path as production, because the file counts once it leaves that path.

4. **Design guardian CSS**: the runner applies the same `cez/design-guardian` rule table to
   `packages/web/src/**/*.css` and `packages/web/e2e/**/*.css`, which oxlint cannot read. It also
   refuses stylesheet overrides that hide or restyle status dots or status pills.

5. **Unit wait discipline** (M07): `cez/test-wait-discipline` reads server test and testkit files
   with an inclusive 10 s floor; `cez/unit-wait-discipline` reads cockpit unit tests with an inclusive 3 s floor.
   Both are AST rules that keep the forms the text scanners they replaced read: the matrix tests in
   `lint/wait-matrix-<profile>.test.ts` (one file per profile) check them against what those scanners reported on 83,688
   generated cells (`lint/wait-matrix.oracle.json`, written by `scripts/record-wait-oracle.ts`).
   Both use `lint/wait-baseline.ts` for the same shrink-only ratchet. The runner checks stale
   entries in the three baselines and the server scan scope. It reads only the files a baseline
   names, parsed by oxlint in process (`lint/wait-oxlint.ts`); a missing baseline is written once
   from the whole suite with `TEST_WAIT_DISCIPLINE_UPDATE=1 npm run lint` (both server baselines) or
   `UNIT_WAIT_DISCIPLINE_UPDATE=1 npm run lint` (cockpit). Existing allowances only shrink, as
   [Shrink-only baselines](#shrink-only-baselines) says. The web host test separately pins
   `asyncUtilTimeout` in `vitest.setup.ts`.

<a id="shrink-only-baselines"></a>

**Shrink-only baselines.** The file-length pins and the three wait-discipline baselines lower
themselves (`lint/baseline-mode.ts`). A local `npm run lint` or `npm run prepr` lowers a pin or count
that the code has fallen below. It passes and prints a `lowered:` line, and `npm run prepr` copies
that line into its report. Commit the baseline with the change. CI (`CI=true`) writes nothing and
fails a stale entry, so a lowering that was not committed cannot reach `main`. The `*_UPDATE=1`
variables remain for one decision: writing a baseline that does not exist. They also lower in CI.
A run never adds or raises an entry. A committed lowering does not block auto-merge: the lint-gate
rule in `.ai/skills/auto-merge/check.mjs` lets a changed baseline through when it only lowers or
drops entries and keeps its `$comment` and every field (`limit`, a site's `count`). A new or
moved entry, a deleted baseline or a dropped field still needs the owner.

CI's `Reject baseline growth` step accepts one relocation without the `baseline-growth` label: an
entry or key that names a file the change moved. The old path must be gone from the head, the
change must add the new path, and every other field must stay equal or shrink. The entry may
name the file by its full path or by its path below a directory both paths share, as the cockpit
baselines do (`routes/x.tsx`), alone or inside a longer string. One old entry serves one new entry. [packages.md § Moving a source file](../areas/packages.md#moving-a-source-file)
lists every file that pins a path.

A non-zero tool exit, unreadable tool output, a plugin that does not load, a config that turns on
a category on, a missing built-in plugin, another rule count than all cez rules plus enabled
built-in entries, and a file that does not parse are failures,
never a pass.

## Where it runs

| Where | How |
| --- | --- |
| CI | The required `Typecheck` job's `Lint` step. The job runs on every change surface, docs-only included, so no test selection skips lint |
| Squeal | Edit-time oxlint diagnostics load `.oxlintrc.json` and the `cez` JS plugin. No unit test runs a repository-wide lint scan. `npm run prepr` reads Squeal’s oxlint result and always runs `node packages/cezar/src/lint/run.ts --repository-only` for file length, design CSS, wait discipline and stale entries. When Squeal’s lint has not finished for the changed files, or there is no daemon, it also runs `npm run lint`. CI’s required Lint step remains the gate (hearsay-tools/cezarion#2426) |
| By hand | `npm run lint` from the repository root, about 5 s on an idle host |

## New safety guards

Prefer a boundary enforced by the language or compiler before adding a safety scanner
(hearsay-tools/cezarion#3100). ES `#private` prevents external access at runtime;
opaque types constrain checked TypeScript callers but do not enforce a runtime boundary.
When a scanner is needed, ban syntax — names and call shapes — with a reasoned
annotation escape for deliberate uses. Track values only when the rule's issue explicitly
asks for it. Existing rules keep their documented analysis and exception mechanisms.

State the rule's static scope at the top of its section: the files and syntax it checks,
its exceptions, and the forms it does not follow. Review findings about rule coverage
against that stated scope. An unsupported value-flow form is not a missing syntax case
when value tracking is outside the contract; do not expand the contract one bypass at
a time. If the required guarantee needs binding, type or value resolution, choose the
appropriate boundary or checker explicitly.

<a id="syntax-scans-read-a-syntax-tree"></a>

**Syntax scans read a syntax tree.** A guard, scanner, testkit or script that classifies
JS/TS syntax (imports, exports, calls, declarations) reads a syntax tree: `runtimeImports` or
`moduleImports` in `packages/cezar/src/core/module-imports.testkit.ts` for the modules a file
loads (`moduleLoads` there for the names a load binds), an oxlint AST visitor (`ast-rule.ts`, or `scanSource` in `ast-tree.ts` outside an oxlint
run), or `@babel/parser`. Regular expressions are for plain text only. A regex import scanner
misses template literals, `import()`, `import x = require()` and comments, and review finds one
form per round (hearsay-tools/squawk#4296). `cez/regex-module-syntax` refuses a regex that
matches module syntax under `packages/`. A plain-text pre-filter before an AST pass, or an
assertion on expected generated text, takes a reasoned
`// oxlint-disable-next-line cez/regex-module-syntax -- <reason>`. Scripts outside `packages/`
follow the same rule without the lint check.

AST source rules share oxlint's parse. `ast-rule.ts` passes the repository-relative file,
node text and parsed comments to visitors. The typed env, home and runner-fact
engines collect facts in oxlint's visitors and decide at `Program:exit`, without reparsing
source or scanning whole-file text. `lint/ast-tree.ts` holds their shared helpers, and the scan
that runs a rule's visitors through oxlint's `RuleTester` for repository checks and tests,
outside oxlint. The cockpit wait engine reads
oxlint's nodes in place, with no copy: `lint/unit-wait-tree.ts` walks them and keeps the node
meanings its checks were written for (a method is one function node, an optional chain link is no
plain call or member). Runner checks still read their
explicit baseline and reader-list inputs. CSS remains a runner check.

## The `cez` rules

| Rule | Refuses | Exceptions |
| --- | --- | --- |
| `cez/attention-bucket-compare-outside-owner` | Direct comparisons of `.bucket` with an attention bucket name in service and cockpit source (hearsay-tools/squawk#2275) | Tests and `.testkit.ts` files; reasoned inline suppressions for the composer's copy, Finish action and Finished heading |
| `cez/automations-capability-read-outside-owner` | A named `capabilities.automations` read in cockpit source (hearsay-tools/squawk#1401) | The availability owner and test/testkit files |
| `cez/subagent-children-outside-dock` | Direct calls to `subagentChildren` in cockpit source (hearsay-tools/squawk#2463) | The dock owner and tests |
| `cez/test-enum-literal` | An object property containing a contract enum literal in test and test-support files (hearsay-tools/cezarion#1812) | Reasoned inline suppressions for fields with another meaning |
| `cez/card-2-contrast` | Unsafe small text on card-2 (hearsay-tools/cezarion#1133, hearsay-tools/cezarion#2423) | `packages/web/src/test/card-2-contrast.baseline.json`, shrink-only |
| `cez/contract-root-import` | A runtime import of a contract package root (hearsay-tools/cezarion#1237) | `contract-root-import.baseline.json`, shrink-only |
| `cez/design-guardian` | The ten original cockpit design checks; each finding names its original rule, reason and token (hearsay-tools/cezarion#2422) | Original inline allowed predicates and reason comments; tests keep their original scope and the guardian suite excludes itself |
| `cez/home-boundary` | `cezarHomeDir` references, `resolveHome` outside `home/` and CLI dispatch, unlisted `homedir()` calls in non-test `packages/cezar/src/`, and test-side CEZ_HOME writes/stubs/deletes | `home-readers.baseline.json`: reasoned OS-user readers with exact call counts, shrink-only; shared `vitest.setup.ts` selects test homes |
| `cez/test-home-write` | Guarded home names in calls, destructuring, runtime import/export specifiers and member references in test code | Same-line `// test-home-read: <reason>` for a deliberate use; use an explicit sandbox path for writes (hearsay-tools/cezarion#2813) |
| `cez/layer-import` | A `core` file that imports a `feature:<name>` file, type-only imports included, or a `core` file that imports a `runner` file. `npm run lint` also fails a source file with no layer in `layers.json` (ADR 0065, hearsay-tools/squawk#3706) | `layer-import.baseline.json`: each importing file and imported file with its count and a reason that starts with the imported layer; shrink-only, stale entries fail. See [Layer import](#layer-import) |
| `cez/launch-read-outside-resolver` | Production launch source fields, captures and selectors outside their resolver (hearsay-tools/cezarion#2744, hearsay-tools/squawk#3774) | Resolver, test and testkit files; lifecycle observations. See [Launch-read ownership](#launch-read-ownership) |
| `cez/native-mock-source` | A test that reads, splices or swaps native mock source (hearsay-tools/cezarion#1479) | None |
| `cez/page-shell-override` | Raw `<h1>` elements, raw `data-route` root elements, ad-hoc page `<header data-slot="…">` markup, and width/gutter/centering class overrides (`max-w-*`, `mx-auto`, `px-*`, `pl-*`, `pr-*`) on `PageShell` templates in cockpit route files; paired with `pageShellStyleProblems` in `design-guardian-css.ts` for route CSS files (hearsay-tools/squawk#4373) | Sticky session/report reader headers (`routes/task-thread/run-header.tsx`, `routes/task-git/report-reader.tsx`) and test/testkit files |
| `cez/button-size-override` | Non-test, non-testkit `.tsx` files under `packages/web/src/`: height class tokens (`h-*`, `min-h-*`, `max-h-*`, `size-*`, behind any variant prefix) in static `className` strings, or inline `style` height/block-size keys, on `<Button>` and `<PageShellActionButton>`, and container variants that size child buttons (`[&>button]:h-11`) without `:not([data-button-size])`. The `size` prop is the one size contract ([web-ui.md § Button sizes](../areas/web-ui.md)). Reads string constants declared in the same file; does not resolve imported constants, helper return values or classes passed through props. |
| `cez/touch-target-spacing` | A string token in a non-test, non-testkit `.ts`/`.tsx` file under `packages/web/src/` that sizes a 44px target in spacing units (`min-h-11`, `min-w-11`, `size-11`, `h-11`, `w-11`, behind any variant). Density shrinks spacing units; use the `-tap` size ([web-ui.md § Touch and phone rules](../areas/web-ui.md), hearsay-tools/squawk#4683) | An explicit list of files that another open change rewrites (hearsay-tools/squawk#4684); the second change to land empties it |
| `cez/parity-runner-subset` | An array literal in a parity file that lists two or more runner ids but not all of them. A parity test selects runners from their declared facts: `runnersWhere()` over `RUNNER_FACTS`, or `exemptWhere()` (hearsay-tools/squawk#3642) | None; a protocol quirk of one runner names that one runner |
| `cez/raw-query-setter` | A raw `useSearchParams` setter in the cockpit (hearsay-tools/cezarion#1649) | `packages/web/src/test/search-params-discipline.baseline.json`, shrink-only and reasoned |
| `cez/regex-module-syntax` | A regular expression that matches JS/TS module syntax (`import`, `export`, `require`, `from`) in any file under `packages/` (hearsay-tools/squawk#4296) | Reasoned inline suppressions for plain-text pre-filters before an AST pass and for assertions on expected generated text |
| `cez/run-fact-reader` | An attention label comparison, a restated usage-limit hold, or an unlisted `autoResumeAt` read (hearsay-tools/cezarion#1496) | `resume-time-readers.json`: add a reader only with its reason |
| `cez/run-history-reader` | An unlisted raw `historyPaths` or `eventsPath` use, or a string/template literal containing `.ndjson` with no preceding character or a preceding character outside `[A-Za-z0-9_-]` (hearsay-tools/cezarion#2420) | `run-history-readers.json`: each file and access kind has a reason; stale entries fail |
| `cez/runner-fact-combination` | A function in a non-test `packages/cezar/src/workflows/` source, nested callbacks included, that touches a runner fact source and reads two or more different fact keys (by property name, static computed key or destructuring key) from any object. Sources: `.inputDelivery`, `.facts`, `.systemPromptOnResume`, `RUNNER_FACTS`, `inputDeliveryOf`, the `InputDelivery` or `RunnerFacts` type, any import of these under another name, a namespace member or a local type alias of them; a source touched at module level counts for every function in the file. The keys come from the declared `RunnerFacts` and `InputDelivery` types. The rule tracks no value, so it over-approximates. Every qualifying function is reported under a name qualified by its enclosing classes and functions. Limits: it does not see a fact read in or returned by a called helper, a dynamic computed key, a source carried in another object's property into a function that touches no source, or a source re-exported or passed in from another module. Shared parity rows run on one runner, and each other fact value has unit tests of its own, not each combination (hearsay-tools/cezarion#2991, ADR 0063) | `COMBINATION_ROWS` in the rule, each with a reason, clears only the function it names: a real combination also names the `<family> <row>` that runs it on every runner; a false positive (an unrelated object with a same-named key) names none. `core/parity-classes.test.ts` checks the reason and that a named row is registered and runs on every runner |
| `cez/runner-id-branch` | An equality comparison (`===`, `!==`, `==`, `!=`) with a runner-id string literal, or a `switch` with a runner-id `case` label, outside `packages/cezar/src/core/` and `packages/cezar/src/runners/`. Shared code reads `RUNNER_FACTS` (hearsay-tools/cezarion#2991) | `runner-id-branch.baseline.json`: each site with its count and a reason, `identity choice: …` or `capability branch; should become a fact: …`; shrink-only, stale entries fail |
| `cez/runner-roster-literal` | An array literal that names every runner id, tests included. Read the registry (`registeredRunners`), or in a test `BUILT_IN_RUNNER_IDS` (`core/built-in-runner-ids.testkit.ts`), which reads the bundled runner folders; a Node-free package reads the runners from `GET /api/v1/runners` (open-mercato/cezar#387) | `runner-roster-literal.baseline.json`: each file with its count and a reason; shrink-only, stale entries fail |
| `cez/test-wait-discipline` | Bare sleeps, bounds at or under 10 s and poll loops without a sufficient deadline in server tests (hearsay-tools/cezarion#2421) | `packages/cezar/src/test-wait-discipline.baseline.json` and `test-wait-discipline-polls.baseline.json` and `lint/server-one-shot-reads.baseline.json`, shrink-only |
| `cez/undocumented-env-name` | A `CEZ_*` or `HSQ_*` name in a shipped source or runner script that `.env.example` lacks | The `CEZ_MOCK_*` prefix |
| `cez/unit-wait-discipline` | Bare sleeps, bounds at or under 3 s and poll loops without a sufficient deadline in cockpit unit tests (hearsay-tools/cezarion#2421) | `packages/web/src/test/unit-wait-discipline.baseline.json`, shrink-only |
| `cez/child-killed-read` | A `ChildProcess.killed` read (open-mercato/cezar#844). See [`ChildProcess.killed` reads](#childprocesskilled-reads-child-killed-read) | None |
| `cez/run-store-testkit-import` | A run-store testkit loaded from production code (hearsay-tools/cezarion#2685) | None |
| `cez/runner-core-import` | A relative import out of a runner folder (`packages/cezar/src/runners/<folder>/`, `fixture/` aside): a runner reads core code only through the runner kit, `@hearsay-tools/squawk/plugin` (`plugin/runner-kit.ts`), so it can leave the package as a plugin (hearsay-tools/squawk#4201) | `runner-core-import.baseline.json`: each importing file and imported file with its count; shrink-only, stale entries fail. The runner migrations of epic hearsay-tools/squawk#4188 drain it |
| `cez/runner-folder-escape` | A relative path (`new URL(…, import.meta.url)`, `join`/`resolve` with literal `'..'` segments, or relative import/export/require) that leaves the file's own runner folder (`packages/cezar/src/runners/<id>/`, `fixture/` aside), or a package import outside `node:*` and `@hearsay-tools/squawk/plugin*`, so every bundled runner folder stays self-contained when copied into `<config>/plugins/` (hearsay-tools/squawk#4255) | `runner-folder-escape/<id>.baseline.json` (one per runner): each file, escape kind (`url`, `path`, `import`, `package`), target and count; shrink-only, stale or misfiled entries fail. The runner slices of epic hearsay-tools/squawk#4232 drain them |
| `cez/stubborn-test-child` | A SIGTERM-ignoring test child with no owner-death check: a string or template that spells a Node empty SIGTERM handler, a shell `trap '' TERM` or a Python `SIG_IGN` for SIGTERM, and a `process.on('SIGTERM', () => {})` call. Scope: test, testkit, `fixtures/`, `__fixtures__/` and native-mock files under `packages/`, and `scripts/*.test.mjs`, which oxlint does not read: `lint/stubborn-test-child.test.ts` runs the rule over them. Build such a child with `packages/cezar/src/stubborn-child.testkit.ts` (hearsay-tools/squawk#3941) | A template that interpolates `ownerGuardShell(…)` or `ownerGuardSource(…)`; same-line `// stubborn-child: <reason>`; the helper, its cockpit copy `packages/web/src/test/stubborn-child.ts` and lint rule tests |
| `cez/test-unpinned-clock-date` | A test file that builds a calendar date (an ISO `YYYY-MM-DD` literal, or `new Date(Date.now() ± …)`) and never pins the clock, so it fails when the real day changes (hearsay-tools/squawk#4194) | `vi.setSystemTime(…)` or `vi.useFakeTimers({ now: … })` anywhere in the file (a bare `useFakeTimers()` starts at the real time and pins nothing); a file comment `// real-clock: <reason>`; `test-unpinned-clock-date.baseline.json`: each file with its site count, shrink-only |
| `cez/active-run-literal` | An ActiveRun literal outside the factory (open-mercato/cezar#811, hearsay-tools/cezarion#1806) | None |
| `cez/active-run-map-write` | A direct active-map write outside RunManager.activate/dropActive (hearsay-tools/cezarion#2419) | Owning methods in RunManager |
| `cez/active-run-autosave-write-outside-owner` | A write or mutable escape of the ActiveRun autosave group (hearsay-tools/cezarion#2520) | Private backing fields and immutable slot installation in createActiveRun |
| `cez/active-run-boundary-write-outside-owner` | A write or mutable escape of the ActiveRun boundary group (hearsay-tools/cezarion#2520) | Private backing fields and immutable slot installation in createActiveRun |
| `cez/active-run-children-write-outside-owner` | A write or mutable escape of the ActiveRun children group (hearsay-tools/cezarion#2520) | Private backing fields and immutable slot installation in createActiveRun |
| `cez/active-run-input-write-outside-owner` | A write or mutable escape of the ActiveRun input group (hearsay-tools/cezarion#2520) | Private backing fields and immutable slot installation in createActiveRun |
| `cez/active-run-session-write-outside-owner` | A write or mutable escape of the ActiveRun session group (hearsay-tools/cezarion#2520) | Private backing fields and immutable slot installation in createActiveRun |
| `cez/active-run-skills-write-outside-owner` | A write or mutable escape of the ActiveRun skills group (hearsay-tools/cezarion#2520) | Private backing fields and immutable slot installation in createActiveRun |
| `cez/active-run-usage-write-outside-owner` | A write or mutable escape of the ActiveRun usage group (hearsay-tools/cezarion#2520) | Private backing fields and immutable slot installation in createActiveRun |
| `cez/active-run-wait-write-outside-owner` | A write or mutable escape of the ActiveRun wait group (hearsay-tools/cezarion#2520) | Private backing fields and immutable slot installation in createActiveRun |

| `cez/agent-session-send-outside-handoff` | Live-session sends outside handToTransport (hearsay-tools/squawk#3774) | Original named owners and syntax exceptions in `owner-policies.ts` and the AST visitors; reasoned oxlint annotations for individual sites |
| `cez/ask-requested-read-outside-projection` | Raw ask.requested comparisons and case labels (hearsay-tools/squawk#3774) | Original named owners and syntax exceptions in `owner-policies.ts` and the AST visitors; reasoned oxlint annotations for individual sites |
| `cez/detached-spawn-outside-helper` | Literal detached: true options (hearsay-tools/squawk#3774) | Original named owners and syntax exceptions in `owner-policies.ts` and the AST visitors; reasoned oxlint annotations for individual sites |
| `cez/e2e-raw-run-seed` | Browser fixture writes to runs.json, including file-local path bindings (hearsay-tools/squawk#3774) | Original named owners and syntax exceptions in `owner-policies.ts` and the AST visitors; reasoned oxlint annotations for individual sites |
| `cez/git-spawn-outside-helper` | Raw git launches, including file-local promisify bindings (hearsay-tools/squawk#3774) | Original named owners and syntax exceptions in `owner-policies.ts` and the AST visitors; reasoned oxlint annotations for individual sites |
| `cez/handoff-write-outside-writers` | File writes or removals outside the three handoff writer functions (hearsay-tools/squawk#3774) | Original named owners and syntax exceptions in `owner-policies.ts` and the AST visitors; reasoned oxlint annotations for individual sites |
| `cez/handoff-written-outside-handoff-module` | File writes naming a handoff outside handoff.ts (hearsay-tools/squawk#3774) | Original named owners and syntax exceptions in `owner-policies.ts` and the AST visitors; reasoned oxlint annotations for individual sites |
| `cez/json-valid-outside-guard` | SQL json_valid calls in string or template fragments (hearsay-tools/squawk#3774) | Original named owners and syntax exceptions in `owner-policies.ts` and the AST visitors; reasoned oxlint annotations for individual sites |
| `cez/liveness-timer-outside-owner` | Run-module timers outside their owners (hearsay-tools/squawk#3774) | Original named owners and syntax exceptions in `owner-policies.ts` and the AST visitors; reasoned oxlint annotations for individual sites |
| `cez/nudge-fact-write-outside-owner` | Literal nudge-fact events outside turn-nudges.ts (hearsay-tools/squawk#3774) | Original named owners and syntax exceptions in `owner-policies.ts` and the AST visitors; reasoned oxlint annotations for individual sites |
| `cez/outcome-write-outside-commit-outcome` | Outcome field writes outside commitOutcome (hearsay-tools/squawk#3774) | Original named owners and syntax exceptions in `owner-policies.ts` and the AST visitors; reasoned oxlint annotations for individual sites |
| `cez/run-fact-write-outside-owner` | Lifecycle fact writes outside their owners (hearsay-tools/squawk#3774) | Original named owners and syntax exceptions in `owner-policies.ts` and the AST visitors; reasoned oxlint annotations for individual sites |
| `cez/run-internals` | Retired internal names and module path fragments (hearsay-tools/squawk#3774) | Original named owners and syntax exceptions in `owner-policies.ts` and the AST visitors; reasoned oxlint annotations for individual sites |
| `cez/run-memory-field-outside-owner` | Per-run Map, Set or WeakMap class fields outside RunMemory (hearsay-tools/squawk#3774) | Original named owners and syntax exceptions in `owner-policies.ts` and the AST visitors; reasoned oxlint annotations for individual sites |
| `cez/run-search-field-list-outside-contract` | Arrays containing both branch and workflow member reads (hearsay-tools/squawk#3774) | Original named owners and syntax exceptions in `owner-policies.ts` and the AST visitors; reasoned oxlint annotations for individual sites |
| `cez/runner-class-outside-factory` | Runner construction or runtime module loads outside core/ (hearsay-tools/squawk#3774) | Original named owners and syntax exceptions in `owner-policies.ts` and the AST visitors; reasoned oxlint annotations for individual sites |
| `cez/server-declared-validator-schema` | Locally declared validator schemas in server.ts (hearsay-tools/squawk#3774) | Original named owners and syntax exceptions in `owner-policies.ts` and the AST visitors; reasoned oxlint annotations for individual sites |
| `cez/skills-read-outside-enabled-skills` | Run skill catalog reads outside enabledSkills (hearsay-tools/squawk#3774) | Original named owners and syntax exceptions in `owner-policies.ts` and the AST visitors; reasoned oxlint annotations for individual sites |
| `cez/skills-write-outside-load-run-skills` | Run skill catalog writes outside loadRunSkills (hearsay-tools/squawk#3774) | Original named owners and syntax exceptions in `owner-policies.ts` and the AST visitors; reasoned oxlint annotations for individual sites |
| `cez/wait-kind-literal-outside-engine` | Wait-kind comparisons, case labels and kind properties outside the engine boundaries (hearsay-tools/squawk#3774) | Original named owners and syntax exceptions in `owner-policies.ts` and the AST visitors; reasoned oxlint annotations for individual sites |
| `cez/worktree-write-outside-manifest` | File-changing fs imports in the two worktree-writing modules (hearsay-tools/squawk#3774) | Original named owners and syntax exceptions in `owner-policies.ts` and the AST visitors; reasoned oxlint annotations for individual sites |

### Static scope of guards without a separate section

These are source checks, not proofs of the values a program will use. Each rule's
`applies` predicate in `packages/cezar/src/lint/` defines its file scope; the table
below states the checked forms and limits. The exceptions in the rule table above
remain in force.

| Guard | Static scope |
| --- | --- |
| `cez/attention-bucket-compare-outside-owner` | Service and cockpit `src/` TS/TSX, excluding `.test.ts`, `.test.tsx` and `.testkit.ts`: equality operators with a direct public `.bucket` operand and a raw attention-name string, in either order. Optional chains count. Computed/private/escaped keys, escaped strings and parenthesized operands do not. Trailing casts follow the former tree-sitter precedence; left casts and parenthesized operands stay out except angle assertions that the old parser binds inside a non-null member receiver. Explicit matrix cells document probe-only parser widenings in `ast-twins-matrix-data.testkit.ts`. No type or value flow. |
| `cez/automations-capability-read-outside-owner` | Cockpit `src/` TS/TSX except `lib/capabilities.ts` and test/testkit files: `.automations` on the exact identifier `capabilities` or a public `.capabilities` member, including optional chains. A direct `typeof capabilities.automations` query and JSX member tags count too (both tags of a paired element). Nested qualified type queries stay out, as do computed/private/escaped names, destructuring and wrapped receivers. No type or value flow. |
| `cez/subagent-children-outside-dock` | Cockpit `src/` TS/TSX except `routes/task-thread/subagent-dock.ts` and tests: a direct `subagentChildren()` call, including optional calls and type arguments (also awaited generic calls), or a plain template tag. Aliases, member calls, escaped names, wrapped callees and generic template tags stay out. Testkit modules stay in scope. |
| `cez/test-enum-literal` | Package `src/` `.test.ts`/`.test.tsx` and `.testkit.ts` files, cockpit `src/test/` and `e2e/` TS/TSX, and service `test/` TS: object-expression pairs with an exact bare or quoted `status`, `kind`, `phase`, `via` or `source` key and a matching raw string fragment. One direct `as` cast counts. Casts to JSDoc-style nullable/non-nullable types (`!T`, `T!`, `?T`, `T?`, with any parentheses) are out of scope; the rule result there is unspecified. These are invalid TypeScript cast types. Computed/escaped keys, templates, destructuring, parentheses, nested casts and other wrappers stay out. No type or value flow. |
| `cez/active-run-literal` | All server `src/**/*.ts`, including tests: the first declarator of a `const`/`let` declaration annotated `ActiveRun` with an object initializer, or an object cast/satisfies expression naming `ActiveRun` (including `as unknown as ActiveRun`). Parenthesized literals and generic type arguments are checked too. Return types, unions and type aliases are outside scope. |
| `cez/active-run-map-write` | Production workflow `.ts` files: direct `.active.set()` and `.active.delete()` calls. Only `this.active` in the nearest owning method of the `RunManager` class is exempt. Nested methods, other classes and other receivers are checked. Computed access and aliases are outside scope. |
| `cez/active-run-*-write-outside-owner` | All server `src/**/*.ts`, including tests: assignments, updates, delete, collection mutators, casts, spread casts, Object/Reflect writes and public fields on named owner classes. The shared metadata in `lint/active-run-write.ts` names slots, getter names, fields, factories and types. Typed names (including imported aliases) are searched within the nearest function; variable bindings and destructuring within the nearest block. The rules keep the former template's bounded alias steps and descendant checks, including parenthesized conditional, logical, sequence and call receiver expressions. Oxlint token checks recover the parentheses ESTree removes; bare owner-bridge calls such as `usageWrites.costs(state.usage)` stay outside alias tracking. They do not resolve arbitrary binding or value flow. Literal quoted computed names are checked; computed templates and expressions are not followed. Private backing fields are exempt. `Object.defineProperty(target, slot, { writable: false, configurable: false })` inside `createActiveRun` is exempt. |
| `cez/run-store-testkit-import` | Non-test `.ts` files in `packages/cezar/src`: a string literal ending in `run-store.testkit` or `run-store-open.testkit`, with or without `.ts`/`.js`, inside an import, an export, an `import()`, an `import x = require()` or any call. A template literal and a path assembled from pieces are out of scope. |
| `cez/runner-core-import` | Non-test `.ts` files under `packages/cezar/src/runners/<folder>/`, every folder but `fixture/`; tests, testkits, `.d.ts` files and `__fixtures__/` stay out: the relative specifier of each `import` and `export … from` declaration (type-only ones included), a literal `import()`, a literal `import('…')` type and an `import x = require('…')`, with `.js` read as `.ts`, that resolves outside the file's own runner folder. A package specifier and a computed specifier are out of scope. |
| `cez/runner-folder-escape` | Non-test JS/TS files (`.ts`, `.tsx`, `.mts`, `.cts`, `.js`, `.jsx`, `.mjs`, `.cjs`) under `packages/cezar/src/runners/<id>/`, excluding `fixture/`, `__fixtures__/`, `*.test.*`, `*.testkit.*` and `*.d.*`: `new URL(spec, import.meta.url)` (or `new globalThis.URL(…)`) whose relative or root-relative literal, static-prefix template or `+`-concatenation resolves outside the file's runner folder; `join`/`resolve` calls (direct, aliased from `node:path*`/`path*`, or member on `path`/`posix`/`win32`/`path.posix`/`path.win32` or an imported path namespace) whose literal `'..'` segments climb out of the runner folder; relative static or dynamic import/export/`require` specifiers that leave the runner folder; and non-relative import/export/`require` specifiers other than `node:*` and `@hearsay-tools/squawk/plugin*` (without `'..'`). Tracks file-local path import aliases only; does not follow arbitrary variables, destructured path bindings, dynamic bases without a static prefix, or `new URL(spec, otherBase)` where the base is not `import.meta.url`. |
| `cez/card-2-contrast` | Cockpit TSX source: JSX text and literal class branches, inherited card surfaces, ink, size and weight. Unknown sizes are conservatively small. Arbitrary runtime class values and computed styles require rendered checks; this is not a browser contrast audit. |
| `cez/contract-root-import` | Static root specifiers in runtime imports and re-exports in the selected package TS/TSX trees, including literal dynamic imports; `import type` declarations and import queries inside type aliases stay allowed. Inline type specifiers and variable-annotation queries are still reported. It does not resolve computed specifiers or transitive imports. |
| `cez/native-mock-source` | TS files under service `src/` and `test/`, excluding the scanner itself: named read calls whose argument identifiers or literal values identify native mock source, `.mockBin` assignments and mock-patcher specifiers. It does not track arbitrary aliases or source bytes through helpers. |
| `cez/page-shell-override` | Non-test, non-testkit `.tsx` files under `packages/web/src/routes/` (excluding `task-thread/run-header.tsx` and `task-git/report-reader.tsx`): raw `<h1>` tags, intrinsic JSX tags setting `data-route`, `<header>` tags carrying a page-header `data-slot` (`page-header`, `page-shell-header`, `plan-page-header`, `gh-masthead`, `repo-header`, `settings-main-header`), static width/gutter/centering class tokens or inline `style` object keys on `PageShell` / `TablePage` / `SplitPage` / `ReadingPage` / `FormPage` / `BoardPage`. Paired with `pageShellStyleProblems` in `design-guardian-css.ts` over `packages/web/src/routes/**/*.css` (physical and logical width, padding, margin-inline, height, block-size, and font-size overrides). Does not resolve runtime-computed class or style variables or non-route components. |
| `cez/mock-scenario-boundary` | Service `mock-*.mjs` scripts except `mock-scenario.mjs`: required runner mocks must contain a recognized scenario-module import. Scripts with that import are checked for shared scenario tokens in string, template and regex literals, with listed native-token exceptions. It does not resolve computed imports or constructed token values. |
| `cez/parity-runner-subset` | JS/TS files under `packages/` whose file name contains `parity`: array literals whose elements are all runner-id strings and that name two or more distinct bundled runner ids (`plugin/bundled-runners.ts`), but not all of them. It leaves out a one-runner list, an array that pairs a runner id with other values, the full roster (`cez/runner-roster-literal`), a list built from parts or held in another file, and runner groups in files that are not parity files. |
| `cez/raw-query-setter` | Cockpit JS/TS source, including tests: variable declarations that acquire a tuple or setter from a direct imported or namespace `useSearchParams` call. Named import aliases are recognized; inter-module value flow is not followed. |
| `cez/regex-module-syntax` | Every JS/TS file under `packages/`, tests and testkits included: regex literals, and the first argument of `new RegExp(…)` or `RegExp(…)` when it is a string, a template literal (its static parts) or a `String.raw` template. It reports a pattern in which `import`, `export`, `require` or `from` is a whole word next to a regex token or code punctuation (`\s`, `\b`, a group, a brace, `*`, a quote, a character class that holds a quote or white space, `\.meta`), or after one space a quote, a brace, `*`, `(` or a declaration keyword, or is one alternative of a group such as `(?:import\|export)`, or stands at a line start (`^`, `\n`, `(?:^\|\n)`, then optional white space) unless one space and a word follow it (`^from the start` is prose). Accepted limits: a line start with other white space forms (`\t*`, `[\t ]*`, `\s{0,4}`, ` {2}`) and `^import x from`. Prose (the keyword, one space and a word), `--import`, `@import` and `require-…` stay out of scope. A pattern built from variables, `+` concatenation or a call is not followed. |
| `cez/run-fact-reader` | Selected package TS/TSX trees: named attention-label comparisons, nearby waiting/resume-time condition shapes (through casts and call arguments), and `.autoResumeAt` reads. Contract owners and test oracles have the existing exclusions. Resume reads require a runtime member expression with the exact property name. Type positions, qualified names in import-equals declarations (`import t = Foo.autoResumeAt`), JSX text/member tags and regex text stay out of scope. Identifier suffixes (`$`, Unicode escapes or letters beyond a window edge) do not make a partial property match. These are accepted limits of the old text scanner's parity (hearsay-tools/squawk#3789). It does not infer arbitrary receivers' types or follow values between modules. |
| `cez/run-history-reader` | Non-test `.ts` files beneath service `src/`: named history path calls and identifier method/accessor declarations, renamed `historyPaths` imports and literal `.ndjson` fragments. Quoted and computed method keys stay outside the old scanner scope. It does not track path values through arbitrary aliases, helpers or computed strings. |
| `cez/runner-fact-combination` | Non-test workflow TS files: functions touching the listed fact sources and at least two declared fact-key names. Import/type aliases and static keys are recognized; receiver values are not tracked. Its source/key forms, over-approximation and excluded helper/dynamic/cross-module flows are listed in the rule table above. |
| `cez/runner-id-branch` | Non-test TS/TSX source in `packages/cezar/src/` outside `core/` and `runners/`, and in `packages/web/src/`. The ids are the bundled runner folders (`plugin/bundled-runners.ts`), plus the legacy `claude-cli`. A literal may sit under parentheses, `as`, `satisfies` or `!`, or be a template with no substitution. The rule tracks no value and knows no type, so it over-approximates: `'pi'` is also a plain word. It leaves out an operand named `t` or `type` (a message or event tag), a comparison of two literals, an id held in a variable or constant, an id tested with `includes`, `has`, a map lookup or a regular expression, and an id used as an object key. |
| `cez/runner-roster-literal` | Every JS/TS file under `packages/`, tests included: array literals whose string elements name every bundled runner id (`plugin/bundled-runners.ts`), in any order, with any other element beside them. It leaves out a list that omits a runner, a roster spelled as a union type, as object keys or as separate arguments, and a list built from parts. |
| `cez/test-wait-discipline` | Server `src/` `.test.ts`/`.testkit.ts` files, excluding fixtures and scanner self-fixtures: one-shot external-state reads after waits with a possible background writer, awaited sleeps, recognized wait calls and poll-loop exits in the syntax shapes the former text scanner matched, with an inclusive 10 s floor. Strings and comments are not code. The rule evaluates supported local bound expressions; bounds supplied from outside the file or through required parameters are left to callers; parameter defaults are evaluated. It does not prove those bounds are sufficient or cover arbitrary helper/control-flow forms. Reasoned `// bound:` comments and the shrink-only baselines remain the exceptions. |
| `cez/unit-wait-discipline` | Cockpit `src/` `.test.ts`/`.test.tsx` files: sleep, wait-bound and poll-deadline syntax with an inclusive 3 s floor. Strings and comments are not code. Supported local bound expressions are evaluated; externally supplied bounds are left to callers. It does not prove those bounds are sufficient or analyze arbitrary helper/control-flow forms. Reasoned `// bound:` comments and the shrink-only baseline remain the exceptions. |
| `cez/test-unpinned-clock-date` | `.test.*` and `.e2e.*` JS/TS files under `packages/`, except `packages/cezar/src/lint/`: a string literal or template part that starts with a valid ISO calendar date, and a `Date.now()` call that is a `+`/`-` operand in the first argument of `new Date(…)`. A `setSystemTime(…)` call, or a `useFakeTimers` call whose object argument has a `now` key, on any object, or a reasoned `// real-clock:` comment, clears the whole file; a comment without a reason is reported. It follows no value: a date built in a helper, held in a variable before `new Date`, or kept as a number is not seen. A baselined file with fewer sites than its count is reported until the count is lowered. |
| `cez/undocumented-env-name` | Shipped package source and runner scripts, excluding tests and fixtures: literal `CEZ_*`/`HSQ_*` spellings and literal suffixes passed to `productEnv`, including named import aliases. It proves name documentation, not computed-name completeness or default behavior. |

The lists live beside the rules in `packages/cezar/src/lint/`, except the query-setter and card-2 contrast baselines,
which keep their paths. CI's baseline-growth gate refuses a `*.baseline.json` that grows.

### Layer import

**Static scope:** non-test `.ts` files under `packages/cezar/src/` that `layers.json` puts in
`core`. The rule reads the relative specifier of each `import` and `export … from` declaration
(type-only ones included), a literal `import()`, a literal `import('…')` type and an
`import x = require('…')`, and maps `.js` to `.ts`. It does not read package specifiers, a
computed specifier, or an import chain through another core file. Imports from `shell`,
`tooling`, `runner` and feature files are outside its scope. Tests, testkits, `.d.ts` files and
`__fixtures__/` have no layer.

`packages/cezar/src/lint/layers.json` is the layer map
([ADR 0065](../adr/0065-define-the-core-by-a-layer-map.md)). Each layer lists paths relative to
`packages/cezar/src`: a directory (`delegation/`), a file-name prefix (`autosave-*`) or one file
(`planner.ts`). The longest matching path wins. The runner's repository checks fail:

- a source file that no path covers: add it to the layer it belongs to;
- a path that covers no file, a path listed twice, and a layer name other than `core`, `runner`,
  `shell`, `tooling` or `feature:<name>`;
- two paths of one length that place one file in two layers;
- a baseline entry whose count differs from the file's imports of that target, a repeated entry,
  or an entry with no reason.

To place a new file, add its path, or let a directory path cover it. Put it in `core` only when
the core needs it with every feature off. To remove an import from the baseline, fix the import,
then lower the entry's `count` or delete the entry; `npm run lint` names each stale entry. Never
add an entry: CI's baseline-growth gate refuses it, unless the owner applies the
`baseline-growth` label. A move to another layer is a one-line change to `layers.json`; when the
move removes a crossing, lower the baseline in the same commit.

### Home boundary

**Static scope:** the service's JS/TS source and test trees, plus repository test/testkit
files through the shared test pattern. The scanner checks home resolver references,
recognized `homedir` callee forms and aliases, and test-side CEZ_HOME selection syntax.
The shared setup is exempt. Static keys are resolved; dynamic keys, computed variables
and eval are outside the scan. Reasoned OS-user readers retain their exact call-count
baseline. This is not general home-value flow analysis.

Home resolution has two named source entry points: `src/index.ts` and
`src/subcommands.ts`. Operator dispatch resolves once; task commands receive no Home.
The process scripts `packages/cezar/scripts/benchmark-workspace-events.ts`,
`benchmark-family-reconcile.ts`, `benchmark-stuck-destroys.ts`, `benchmark-run-store.ts`,
`measure-transcript-facts-health.mjs`, and `.ai/scripts/probe-questions.ts` resolve
once at their existing environment boundary. Scripts are outside this rule's scope.
The OS-user reader list has one entry per file, with a reason and a call count.
New calls fail per-file lint. Removed calls or files fail the whole-repository
stale-entry check until the count or entry shrinks. CI's baseline-growth gate
refuses additions and increased counts after this list lands.

Tests use `Home.sandbox(dir)` and the shared test selector. Reading CEZ_HOME and
passing it in a child process environment remain allowed. Test fixtures prove each
forbidden form, parser errors, stale entries and the CI growth ratchet.

### Test home boundary

**Static scope:** guarded names in test/testkit runtime syntax, with a reasoned same-line
annotation escape. This rule checks names and positions, not aliases, filesystem sinks
or whether a home value is later written. The file pattern, checked positions and
excluded computed/type-only forms are detailed below.

`cez/test-home-write` and `cez/home-boundary` share `TEST_FILE`, the regular
expression `\.(?:test|testkit)\.[cm]?[jt]sx?$`, across the repository. Both cover
`.test` and `.testkit` files with `.js`, `.jsx`, `.ts`, `.tsx` extensions and
their `m`/`c` variants, including JSX source in these files. The shared pattern keeps ambient-home syntax and CEZ_HOME selection
checks on the same test surfaces. Oxlint scans package tests. The lint
runner applies the same two scanners to tracked and unignored new test files outside
`packages/`, including the two node:test projects. Neither rule has a test baseline.
The guarded names are `homedir`, legacy `cezarHomeDir` and `resolveHome`.
`home/resolve.ts` exports only `resolveHome` as an environment-to-Home resolver.
The Squawk path helpers in `paths.ts` take an explicit `Home`; its agent-home
and tilde APIs remain separate APIs.

The rule checks syntax only. It reports these positions:

- Bare calls and member calls ending in a guarded name.
- Guarded keys in any destructuring pattern, including parameters, catch clauses,
  loop targets, nesting, defaults, rest and TypeScript expression wrappers.
- Guarded names in runtime import/export specifiers, including renamed imports
  and re-exports. An import line needs its own annotation.
- Member references ending in a guarded name, including values passed or assigned.

A permitted use requires `// test-home-read: <reason>` on the same line. The
reason must be nonempty. Only a real line comment grants an exception. Imports
and each guarded use need their own comment. Existing uses were audited as pure
comparisons, sandbox discovery, mocked writes, refusal probes or resolution of
temporary sandbox envs. The annotation is a review contract, not proof of later
read-only behavior. Use `Home.sandbox` or the selected sandbox HOME for writes.

Repeated independent reviews found new binding forms and false positives in alias
tracking. The syntactic rule has no binding or value-flow model. It ignores fixture
strings/comments, explicit type-only syntax and unrelated data-property definitions such
as `{ homedir: '/tmp' }`. Static identifier/string keys are checked directly;
computed expressions such as `os['home' + 'dir']`, eval and cross-module flow are
outside the scan. An allowed import alias is not followed to later calls under
a different name. Runtime TypeScript namespaces/modules, enum initializers, export
assignments, parameter properties and decorators are scanned. Only explicit type
nodes, ambient/declare-only declarations and type import/export specifiers are
skipped; `as`/`satisfies` expressions still scan their runtime operand.

The following are operational tools or read-only helpers, not test source. This
classification preserves existing commands and legacy paths (hearsay-tools/cezarion#2813).

| Surface | Classification and reason |
| --- | --- |
| `packages/cezar/scripts/*benchmark*` | Developer tools; their sandbox/marker checks protect benchmark state while retaining explicit command environments |
| `packages/cezar/scripts/measure-transcript-facts-health.mjs` | Developer measurement tool; it selects its own marked scratch home |
| `.github/scripts/mutants-file.cjs` | Developer mutation tool; probe children use test homes and its host `~/.cache/cez/mutants` remains a cache |
| `packages/cezar/src/runners/pi/extensions/pi-project-skills.mjs` | Runtime helper; it discovers the operator's installed agent skills (listed in `home-readers.baseline.json`) |
| `packages/web/e2e/browser-launch.ts` | Read-only discovery of installed browser launch settings |
| `scripts/test-parity.mjs` | Read-only discovery of the installed Squeal launcher |
| `packages/web/e2e/workspace-registry.ts` | Its homedir read is a refusal guard; writes use the explicit shared sandbox |

All test entry points use `scripts/test-home-setup.mjs`. It imports no product
modules, scrubs inherited CEZ flags once, and pins HOME, USERPROFILE, CEZ_HOME and
all four XDG home overrides inside the sandbox. It removes XDG_RUNTIME_DIR and
creates a `test` marker. Per-test repair retains test-owned beforeAll flags and
the P1b Home selector. Browser workers load `scripts/test-browser-home-env.mjs`:
they retain host HOME and USERPROFILE for installed browser discovery (the P0b
exception), while CEZ_HOME and XDG overrides use a private marked sandbox.

### Runner classes (`runner-class-outside-factory`)

The oxlint AST rule checks production `.ts` files in `packages/cezar/src` outside a runner's
own folder (`runners/<id>/`); it ignores tests and testkits (hearsay-tools/cezarion#2939). Only a runner definition's
`loadAdapter` constructs a runner class; other code takes a `RunnerFactory`, such as
`createRunner` in `core/runner-registry.ts`.
The rule reports `new` of a class that implements `AgentRunner`, on the bare name or as a
namespace member. It also reports a run-time load of a concrete runner module
`runners/<id>/<name>-runner.ts`: a static import or re-export that is not `import type` or `export type`,
a dynamic `import()` and a `require()`. `core/agent-runner.ts` stays allowed.
`packages/cezar/src/runner-class-rule.test.ts` holds the class names to the classes in `runners/`.
The rule knows no type and resolves no import. It leaves out a class under another name and a
computed module specifier. It reports an inline `import { type X }`, and a type query
`import('…').X` outside a type alias or a type annotation. It has no baseline.

### Wait-kind literals (`wait-kind-literal-outside-engine`)

The rule checks production `.ts` files in `packages/cezar/src`; it ignores tests and testkits
(hearsay-tools/cezarion#3133).
It reports `===`, `!==`, `==` and `!=` comparisons of `kind` or `*.kind` with a wait-kind
literal, case labels with one, and `kind:` entry literals, including `as const` and `satisfies`.
Its exceptions are the reasoned allow-list in the rule's `ignores`, kept current by the stale-entry test.
It does not follow kinds held in variables, indexes or types, and excludes the request kind `request`.

### Liveness timers (`liveness-timer-outside-owner`)

The rule checks production `.ts` files in `packages/cezar/src/workflows/run/` and
`packages/cezar/src/workflows/run.ts`; it ignores tests and testkits (hearsay-tools/squawk#3662).
It reports a call of `setTimeout` or `setInterval`, bare or as a member. A run's liveness bound
is a row of `LIVENESS_BOUNDS` in `workflows/run/liveness-timers.ts`, armed through
`LivenessTimers.arm`. The wait engine, `worker-orphans.ts` and `worktree-autosave.ts` are in the
reasoned allow-list in the rule's `ignores`, kept current by `liveness-timer-rule.test.ts`. A local
awaited pause or a manager interval takes a line-level `oxlint-disable-next-line cez/liveness-timer-outside-owner -- <reason>`. The rule
does not follow a timer function under another name. It has no baseline.

### The nudge fact (`nudge-fact-write-outside-owner`)

The rule checks production `.ts` files in `packages/cezar/src`; it ignores tests and testkits
(hearsay-tools/squawk#2452, ADR 0064). It reports a `kind: 'nudge-fact'` entry in an object
literal: the boundary event that records or retires the nudge fact. Only
`workflows/run/turn-nudges.ts` sends it; another module calls `retireNudge(state)` there. The
`cez/active-run-boundary-write-outside-owner` AST rule keeps the fact itself inside
`BoundaryGroup`. The rule does not follow an event built under a computed key. It has no baseline.

### Per-run memory fields (`run-memory-field-outside-owner`)

The rule checks production `.ts` files in `packages/cezar/src/workflows/run/` and
`workflows/run.ts`; it ignores tests and testkits (hearsay-tools/squawk#2064, ADR 0064).
It reports a class field, public or `#private`, static or not, whose initializer is `new Map`,
`new Set` or `new WeakMap` by bare name. Per-run memory goes into `RunSlot` in `run-memory.ts`,
which releases it when the run ends, is deleted or the manager is disposed.
Its exceptions are the reasoned allow-list in the rule's `ignores`, kept current by
`run-memory-field-rule.test.ts`. It does not follow a map assigned in a constructor or a method,
a member constructor such as `new globalThis.Map()`, or a map a helper call builds.

### Agent session sends (`agent-session-send-outside-handoff`)

The oxlint AST rule checks production `.ts` files in `packages/cezar/src`; it ignores tests,
testkits and `core/`, where the runners are the transport (hearsay-tools/squawk#1289, ADR 0064).
It reports a `sendAgentMessage(...)` call on any receiver, and a `sendMessage(...)` call on any
receiver but the manager and module API (`this`, `manager`, `host`, `this.host` and a receiver
ending in `inputDelivery`), unless the call sits in the arguments of `handToTransport(...)` in
`workflows/run/input-delivery.ts`. That function records the session's delivery attempt, which a
clean close reads before it counts a failed wake delivery. The rule knows no type: it leaves out a
send through a destructured or renamed method. It has no baseline and no exception.

### `ChildProcess.killed` reads (`child-killed-read`)

The `cez/child-killed-read` AST rule checks production `.ts` files in `packages/cezar/src`; it
ignores tests and testkits (open-mercato/cezar#844). It reports a `.killed` member read on any receiver and a
`killed` key in a destructuring pattern. `ChildProcess.killed` says a signal was delivered, not
that the child ended; a watchdog asks `trackChildExit(child)` in `core/agent-runner-values.ts`.
The rule knows no type. It leaves out a receiver whose name ends in `error`, `err` or `failure`,
because the error of an exec call carries its own `killed`. It also leaves out a computed key.
It has no baseline.

### Git spawns (`git-spawn-outside-helper`)

The oxlint AST rule checks production `.ts` files in `packages/cezar/src`; it ignores tests,
testkits and `git-command.ts`, the one module that starts git (hearsay-tools/squawk#3207,
epic hearsay-tools/squawk#3644). It reports a call whose first argument is the literal `git`
(a string, or a template with no substitution) through `execFile`, `execFileSync`, `spawn` or
`spawnSync`, bare or as a member, through `promisify(...)` called in place, or through a name
the same file binds to `promisify(...)`. It also reports `exec` and `execSync` when the shell
command starts with `git `. Use `git`, `runGit`, `gitSync` or `spawnGit`: each drops the inherited
`GIT_DIR`, `GIT_WORK_TREE`, `GIT_INDEX_FILE` family, so git acts on `cwd`. The rule knows no
value: it leaves out a command held in a variable (`spawn(cmd, …)`) and a launcher alias imported
from another module. It has no baseline and no exception.


The generated reader matrices in `packages/cezar/src/lint/reader-matrix/` pin 444 method/key
cells and 19,548 wrapper/operand/container/operator cells to finding IDs captured from the `9f43ee092` scanners
(hearsay-tools/squawk#3789). Operand and container cells include quoted/template literals,
wrapped, chained, called, binary and unary member operands; called or uncalled functions;
and logical text under `??`, arrays, call arguments, conditionals, sequences and assignments.
The AST supplies candidate sites. The old join test reads bounded slices of one blanked source:
the nearest resume access must fit within 160 characters, with `&&` or `||` and no `;`, `{` or `}`
between the sites. Window cells pin that limit with operand suffixes. Raw property spellings
and the original comparison token gap distinguish escaped names and parentheses. The data stores a finding-set
table and an outcome index per cell, plus a digest of the generated cells to refuse stale
expectations. Run `node packages/cezar/src/lint/reader-matrix/generate.mjs` to reproduce the
capture from the historical modules in a temporary directory. Tests use only the committed data;
the parity cells have no unlisted differences. A separate documented-limits list stores current
expectations beside historical finding IDs, with both included in the checked limits digest. H4 excludes text-only `.autoResumeAt` matches in type
positions, qualified names in import-equals declarations (`import t = Foo.autoResumeAt`),
JSX text/member tags and regex text. H5 excludes partial identifiers at `$`, a Unicode
escape or the 160-character slice edge. These old text-scanner accidents are accepted differences;
the AST rule requires runtime member expressions with complete property names.

### Owner and reader AST scope

The owner and reader rules ported in hearsay-tools/squawk#3774 retain the original
file lists and exclusions in `packages/cezar/src/lint/owner-policies.ts`. They visit
`.ts` files only. In particular, `cez/ask-requested-read-outside-projection` and
`cez/run-search-field-list-outside-contract` leave `.tsx` out of scope: their former
YAML listed it, but `language: typescript` did not scan it. This port preserves that
behavior. All other limits below are syntax limits; these rules resolve no type or
value from another module.

`cez/e2e-raw-run-seed`, `cez/git-spawn-outside-helper` and
`cez/server-declared-validator-schema` collect variable declarations in a Program
pass. They retain the original file-local binding lookup, including declarations
inside nested functions and declarations after a use. They do not follow aliases
through another binding. `cez/run-search-field-list-outside-contract` visits every
member under each array, including nested expressions. `cez/run-internals` checks
each identifier, private name, string literal and fixed template fragment; comments
and paths assembled from fragments stay outside its scope. Its scan is now limited
to `packages/`, the existing oxlint `LINT_PATHS`; the former YAML rule could also
check TypeScript files outside that tree. This is an accepted scope change for this
port. `LINT_PATHS` stays unchanged.

`cez/json-valid-outside-guard` checks fixed literal fragments, not assembled SQL.
`cez/ask-requested-read-outside-projection` checks equality comparisons and case
labels with the event string; emitters and dispatch table keys stay allowed. Its
one prior baseline site in `core/managed-session.ts` now has a reasoned oxlint
annotation because it pauses the transport and reads no payload. The three empty
baselines were deleted. No AST rule adds a baseline mechanism.

## Add a rule

For a safety guard, first apply [New safety guards](#new-safety-guards) and document
its static scope before implementing its scanner.

1. Write the rule in `packages/cezar/src/lint/<rule>.ts` as an `AstRule` (`ast-rule.ts`): its
   scope (`applies`) and the ESTree visitors it returns from `create(report, context)`, such as
   `MemberExpression` or `ImportDeclaration`. Oxlint parses each file once for every rule, so a
   visitor costs no parse. Read node fields through `child`, `children`, `nameOf` and `stringOf`.
   Never match text over a whole file in a new rule.
2. Name the owner or helper to use instead in each message, with a repository-qualified citation.
3. Add it to `AST_RULES` in `plugin.ts` and turn it on in `.oxlintrc.json` as `"error"`.
4. Pin it with `ruleCases(rule, { file, valid, invalid })` from `ast-rule.testkit.ts` in
   `ast-rules.test.ts`. Oxlint's own `RuleTester` runs each snippet in the test process, and each
   invalid snippet must give exactly one finding. Existing imperative fixture suites can use
   `checkRule(rule, file, source)` from the same testkit; it runs the same oxlint visitors and
   returns their findings without starting a CLI. Add a seeded violation to `plugin.test.ts`,
   which runs the real oxlint. A deliberate exception is
   `// oxlint-disable-next-line cez/<rule> -- <reason>`; add no baseline.
5. Put a whole-repository check (a baseline, a stale entry) in `run.ts`, never in a rule: oxlint
   runs rules per file, in parallel.
6. A new gate file, such as a helper the rule exempts or a script it runs, goes on the auto-merge
   never-list (`.ai/skills/auto-merge/check.mjs`) or into `NOT_A_GATE` in
   `.github/scripts/auto-merge-gates.test.cjs` with a reason. A test that reads a file by path, not
   by import, needs a `squeal.config.json` `inputs` row for that file
   (`scripts/test-inputs.test.mjs`). `npm run prepr` runs both guards on every change.
7. Check what the rule costs before you open its pull request:
   `node packages/cezar/scripts/profile-lint.ts --compare origin/main` lints `origin/main`'s tree
   with its own config, then the working tree, in 5 alternating rounds (`--runs N` changes the
   count). A base that names an existing file is an oxlint config over the working tree. It prints
   each side's user-CPU median and range, the sum of oxlint's JS time per rule
   (`--debug timings`), each rule's change, and the 1-minute load against the core count. Put
   that report in the pull request; a CPU claim about lint needs it.
   User CPU is evidence only when the median 1-minute load is below half the core count. Above
   that ceiling the report says so: then report the `--debug timings` sums, which host load does
   not move. [Performance measurements](../performance/README.md#method-rules) holds the method
   rules. `--alone` and `--families` print the user CPU of oxlint with each rule or family alone,
   next to built-ins only, the plugin with no visitor, and no-op visitors on every file.
   Every rule's JS runs on one thread. Keep per-file work in one pass: no walk of the whole tree
   on top of oxlint's own, no list built per node, and a per-node cache under a symbol key on the
   node: oxlint replaces `WeakMap` with a slower wrapper (hearsay-tools/squawk#3774).

## Migration inventory

Snapshot: the tree at hearsay-tools/cezarion#2416. A **case** is one Vitest `it` (one per rule for a
looped case). **Moved** cases now run in `npm run lint`; the scanner's fixture cases stay as tests.

### Moved

| Family | Old file | Moved cases | Retained in the old file |
| --- | --- | --- | --- |
| Contract import boundaries (M01) | `packages/cezar/src/contract-import-boundaries.test.ts` | 2: no root import; each exemption still imports a root | 33 scanner cases; the api-client shim mirror, which compares files rather than scanning shapes |
| Raw query setters (M02) | `packages/web/src/test/search-params-discipline.test.ts`, now `packages/cezar/src/lint/raw-query-setter.test.ts` | 1: no setter outside the baseline | 8 scanner cases; the exception-policy guard on the baseline |
| Native mock boundaries (M03) | `packages/cezar/src/mock-source-boundary.test.ts` | 1: no test reads or swaps mock source | 9 scanner cases |
| Active-run map ownership (M04) | `packages/cezar/src/workflows/run-active-pin.test.ts` (removed) | 2 ownership scans replaced by `cez/active-run-map-write`; call-presence scan retired (hearsay-tools/cezarion#2419) | Harness parity R48 runs execute and Continue, checks active pins and release from memory |
| Shared run-fact readers (M05) | `packages/cezar/src/run-fact-readers.test.ts` | 2: no finding; every listed reader still reads | 27 scanner cases |
| Run-history readers (M06) | `packages/cezar/src/runs/history-readers.test.ts` | 1: no raw transcript path outside its owners | The adapted predicate fixture and both compression/reopen behavior cases; new lint fixtures pin helpers, dynamic paths, fixed strings, comments and stale exceptions |
| Unit wait discipline (M07) | `packages/cezar/src/test-wait-discipline.test.ts`, `packages/web/src/test/unit-wait-discipline.test.ts` | 4: server scope, two server baseline checks, cockpit baseline check; the reads-to-end check went with the text scanner (oxlint reports a file that does not parse) | 91 server fixtures; 79 cockpit fixtures moved to `packages/cezar/src/lint/unit-wait-discipline.test.ts`; both now lint through oxlint, and `lint/wait-matrix-<profile>.test.ts` add the oracle cells; host `asyncUtilTimeout` test stays in web |
| Design guardian (M09) | `packages/web/src/design-guardian.test.ts` | 11: ten per-file rules and status stylesheet ownership; walker replaced by discovery fixtures (see per-case inventory below) | Two named-content cases (Poppins license, reserved purple); fill-accent spelling fixture moved beside the scanner |
| Card-2 contrast (M10) | `packages/web/src/test/card-2-contrast.test.ts`, now `packages/cezar/src/lint/card-2-contrast.test.ts` | 1: no new unsafe small-text site or stale baseline entry | 20 scanner fixture cases; static classes only, dynamic styling still needs browser evidence |
| Environment-name documentation (M11) | `packages/cezar/src/env-example.test.ts` | 1: every `CEZ_*` name documented | 4 scanner cases |
| File-length budget (M12) | `packages/cezar/src/file-length.test.ts` | 1: no unpinned long file, grown pin or stale pin | 6 fixture cases |
| Existing syntax-tree enforcement | `packages/cezar/src/lint/ast-rules*.test.ts` | 14: one repository scan per former rule | Every former YAML case now runs through the oxlint RuleTester; stored parser counts pin parity. The retired scanner, baseline helpers and binary resolver have been removed |

42 cases moved; M04's call-presence case retired. Update modes moved with them:
`FILE_LENGTH_UPDATE=1 npm run lint`,
`TEST_WAIT_DISCIPLINE_UPDATE=1 npm run lint` and `UNIT_WAIT_DISCIPLINE_UPDATE=1 npm run lint`.
Since hearsay-tools/squawk#3908, a local run lowers these baselines without the variable
([Shrink-only baselines](#shrink-only-baselines)).


### Deferred

| Family | Current file(s) | Why not in this migration | Follow-up |
| --- | --- | --- | --- |

### Retained

| Family | File | Reason |
| --- | --- | --- |
| Browser wait discipline (M08) | `packages/web/src/test/e2e-wait-discipline.test.ts` | Its two-line and twelve-line windows depend on formatting; a lint rule would harden a heuristic without new evidence. The named cross-package exception in `check-clones.cjs` permits only `packages/cezar/src/lint/wait-baseline.ts` and `packages/web/src/test/wait-baseline.ts`; remove it when M08 moves into lint |
| AGENTS.md byte budget (M12) | `.github/scripts/agents-md-budget.test.cjs` | A document budget, not a source rule; it costs under a millisecond in `node:test` |
| Run-search readers (M13) | `packages/cezar/src/run-search-readers.test.ts` | Required-presence checks: a dead `matchesRunSearch(…)` call satisfies them, so they are not proof enough for a hard rule |

### Adopted built-in correctness rules

hearsay-tools/cezarion#2425 adopts these 93 rules. Each entry is explicit, at severity `error`;
an oxlint upgrade cannot enable another rule through a category default.

| Plugin | Rules (prefix omitted) |
| --- | --- |
| `eslint` (56) | `constructor-super`, `for-direction`, `getter-return`, `no-async-promise-executor`, `no-caller`, `no-class-assign`, `no-compare-neg-zero`, `no-cond-assign`, `no-const-assign`, `no-constant-binary-expression`, `no-constant-condition`, `no-debugger`, `no-delete-var`, `no-dupe-class-members`, `no-dupe-else-if`, `no-dupe-keys`, `no-duplicate-case`, `no-empty-character-class`, `no-empty-pattern`, `no-empty-static-block`, `no-eval`, `no-ex-assign`, `no-extra-boolean-cast`, `no-func-assign`, `no-global-assign`, `no-import-assign`, `no-invalid-regexp`, `no-irregular-whitespace`, `no-iterator`, `no-loss-of-precision`, `no-misleading-character-class`, `no-new-native-nonconstructor`, `no-nonoctal-decimal-escape`, `no-obj-calls`, `no-self-assign`, `no-setter-return`, `no-shadow-restricted-names`, `no-sparse-arrays`, `no-this-before-super`, `no-unassigned-vars`, `no-unreachable`, `no-unsafe-finally`, `no-unsafe-negation`, `no-unsafe-optional-chaining`, `no-unused-expressions`, `no-unused-labels`, `no-unused-private-class-members`, `no-unused-vars`, `no-useless-backreference`, `no-useless-catch`, `no-useless-escape`, `no-useless-rename`, `no-with`, `require-yield`, `use-isnan`, `valid-typeof` |
| `oxc` (14) | `bad-array-method-on-arguments`, `bad-char-at-comparison`, `bad-comparison-sequence`, `bad-match-all-arg`, `bad-min-max-func`, `bad-object-literal-comparison`, `bad-replace-all-arg`, `const-comparisons`, `double-comparisons`, `erasing-op`, `missing-throw`, `number-arg-out-of-range`, `only-used-in-recursion`, `uninvoked-array-callback` |
| `typescript` (11) | `no-duplicate-enum-values`, `no-extra-non-null-assertion`, `no-misused-new`, `no-non-null-asserted-optional-chain`, `no-unnecessary-parameter-property-assignment`, `no-unsafe-declaration-merging`, `no-useless-empty-export`, `no-wrapper-object-types`, `prefer-as-const`, `prefer-namespace-keyword`, `triple-slash-reference` |
| `unicorn` (12) | `no-await-in-promise-methods`, `no-empty-file`, `no-invalid-fetch-options`, `no-invalid-remove-event-listener`, `no-new-array`, `no-single-promise-in-promise-methods`, `no-thenable`, `no-unnecessary-await`, `no-useless-fallback-in-spread`, `no-useless-length-check`, `prefer-set-size`, `prefer-string-starts-ends-with` |

`no-unused-vars` ignores arguments, variables and caught errors whose names start with `_`, and
ignores rest siblings. The `**/mock-*.mjs` override also ignores arguments: the mock scenario
handlers keep uniform signatures. No built-in rule has a baseline.

Two deliberate cases have reasoned inline disables: `no-empty-pattern` for Vitest 4's required
fixture destructuring parameter, and `unicorn/no-thenable` for a test that observes an await.

| Rule left off | Reason |
| --- | --- |
| `no-control-regex` | Control-character patterns strip ANSI output and refuse unsafe paths and environment values. Every finding was deliberate sanitization. |
| `unicorn/no-useless-spread` | Snapshot copies protect iteration while collections mutate. The dangerous autofix removes that protection, and the rule cannot allow these snapshots. |
| `typescript/no-this-alias` | The getter facade and instance captures in mocks need the alias. They do not use the obsolete `self = this` pattern the rule targets. |

The 15 type-aware TypeScript correctness rules remain off and outside this adoption. They require
`--type-aware`; adopting them needs a separate review: `await-thenable`, `no-array-delete`, `no-base-to-string`, `no-duplicate-type-constituents`, `no-floating-promises`, `no-for-in-array`, `no-implied-eval`, `no-meaningless-void-operator`, `no-misused-spread`, `no-redundant-type-constituents`, `no-unsafe-unary-minus`, `no-useless-default-assignment`, `require-array-sort-compare`, `restrict-template-expressions`, `unbound-method`. Other built-in categories remain off.

### Design guardian (M09)

**Static scope:** syntax nodes, literal tokens and CSS selector/body patterns in
the rule table, with their original file predicates and reasoned exceptions. The fixture
home check is a same-line heuristic; it does not establish a child's environment.

hearsay-tools/cezarion#2422 accounts for all 18 original cases (the issue's count of 17 omitted
one). The shared table lives in `packages/cezar/src/lint/design-guardian.ts`. Source visitors
check calls and literal tokens. The CSS runner keeps its string-aware comment stripper.
Applicability, allowed predicates and their reasons remain unchanged.

| Original case | Fate and guarantee |
| --- | --- |
| `no-raw-hex-colors` | Moved: `cez/design-guardian`; CSS also runs the same table in the runner |
| `no-amber-text` | Moved: same rule and CSS runner; pending-strong stays allowed |
| `no-color-named-or-ambiguous-brand-utilities` | Moved: same rule and CSS runner; token-sheet exception kept |
| `no-action-color-as-chrome` | Moved: same rule and CSS runner; original deliberate gold surfaces kept |
| `no-fill-accent-as-ink` | Moved: same rule and CSS runner; all original ink spellings kept |
| `no-raw-black-white` | Moved: same rule and CSS runner; original overlay exceptions kept |
| `no-native-dialogs` | Moved: same rule over executable src and e2e, including tests; no exception |
| `no-dark-variant` | Moved: same rule and CSS runner; same matched token |
| `fixture-serve-must-pin-cez-home` | Moved: same rule over e2e; still a same-line heuristic, not proof of a child's environment |
| `no-100vh` | Moved: same rule and CSS runner |
| No stylesheet hides or restyles a status dot or pill | Moved: `guardianCssProblems` in the lint runner; original selector/body regexes |
| Actually scans the codebase | Replaced: nested src/e2e CSS discovery fixture, real oxlint src/e2e fixtures and fail-closed plugin/config checks pin discovery without a test-time repository walk |
| Poppins typeface | Retained: installed font license only; the stylesheet import and `--sans` pins were removed |
| Mineral-teal/gold vocabulary | Retained: purple stays reserved for `merged*`, `running` and `status-running` tokens; the exact token hex pins were removed |
| Live-run purple | Removed: `status-dot.test.tsx` proves every tone, running and info included, has its own fill |
| Merged-chip purple | Removed: a stylesheet-text pin |
| Shared-control rhythm | Removed: Tailwind class pins; touch targets are measured in a browser |
| Fill-accent ink spellings | Retained scanner fixture, moved to `packages/cezar/src/lint/design-guardian.test.ts` beside its rule |

The two content tests stay in `packages/web/src/design-guardian.test.ts`. They read only the files
named in their assertions; no source walk runs at import. Their old duration weights were removed
from both duration manifests because they measured the removed repository scan; the sequencers use
the upper-quartile fallback until successful CI suite summaries provide fresh measurements. Historical
benchmark snapshots keep their original measurements.

### Mock lifecycle boundary

**Static scope:** named helper definitions and a literal in service `mock-*.mjs` scripts,
excluding the shared lifecycle owner. This checks source spellings, not lifecycle
behavior or helper aliases.

`cez/mock-lifecycle-boundary` keeps the no-progress stall, readiness pid and release
wait in `scripts/mock-lifecycle.mjs` (hearsay-tools/cezarion#1529). Other `mock-*.mjs`
scripts cannot define the old lifecycle helpers or contain the `watchdog.pid` literal.
Synthetic cases pin the scanner; tests never read native mock source.

### Product environment reads

**Static scope:** shipped source and runner scripts selected by `scannedEnvFile`, excluding
tests and fixtures. The scanner recognizes the env objects, local aliases, static keys
and type annotations listed below; it is not whole-program value-flow or type analysis.
The product-env accessor itself is exempt. Computed reads on recognized env objects
are reported; unrecognized cross-module paths
remain outside the scan. Existing exact-expression exemptions remain in force.

`cez/product-env-read` requires shipped source and runner scripts to use
`productEnv('SUFFIX', env?)` from `core/product-env.ts`. The helper selects `HSQ_`
first by presence (an empty string wins), then `CEZ_`. Its optional third boolean
keeps the child-env boundary's case-insensitive lookup. Home resolution uses
`legacyHomeEnv(env)` for the migration source and `preferredHomeEnv(env)` for the
split-layout override; it keeps its existing empty/default-home rules.

The AST scanner covers dot and optional reads, literal brackets and static
expressions, env arguments, simple env aliases, nested destructuring declarations,
assignments, parameters and loop targets, and computed indexing on env objects.
Object annotations support `ProcessEnv` under any qualification, queries of
`process.env` and `globalThis.process.env` (including bracket types), object utility
wrappers, unions, intersections and local type aliases. Arrays and scalar types
are not env objects. Unresolved computed sites are
recorded as `computed` with name `*`; conversion must inspect their possible
suffixes. Tests, testkits, fixtures, plain assignments and deletes are exempt.
Compound assignments and updates remain reads. Helper calls require literal
suffixes; `cez/undocumented-env-name` derives both names from them.

`product-env-read.baseline.json` is empty after hearsay-tools/cezarion#2971.
The file remains for CI's shrink-only ratchet; no product-setting allowance may grow.
Permanent non-setting reads live separately in `nonSettingEnvReads` in the lint
source. Each names its file, computed form, exact expression and reason. They cover
OS PATH, XDG roots, HOME_LAYOUT_ENV projection, third-party Bedrock/Vertex toggles,
controller tool-authority transport, generic mock env interpolation/recording and
benchmark snapshot/restoration. The scanner only exempts anonymous computed sites;
a literal product-setting name never qualifies. `mockEnvReadExemption` permits
only `CEZ_MOCK_*` controls in `packages/cezar/scripts/mock-*.mjs`. These names
belong to fixtures, even though the scripts ship in the package. Mock reads of
real product settings still use the shared helper. Tests pin each exemption and
reject named product reads and altered expressions in those same files.

`legacyEnvNames(env)` collects old names independently of reads so boot can also
report shadowed, empty and retired settings without values. The generated legacy
launcher shell keeps its explicit permanent `CEZ_HOME` fallback (spec section 4).

Computed-key resolution accepts only string literals, static templates and immutable
literal aliases. Member access, calls, mutable bindings, cycles and duplicate or
shadowed binding names remain unknown computed reads. REMOTE uses the explicit
`remoteEnvEnabled` accessor: either prefix's exact `1` keeps hosted mode enabled,
including for old CEZ-only service files awaiting their next deploy.

#### Known limits

- Untyped values passed across files, function return values and values stored in
  object containers do not carry env identity into the receiving expression.
- Type aliases imported from other modules are not resolved. Local aliases support
  object utility wrappers and generic substitutions. Interface inheritance,
  conditional and mapped types require a type checker and are outside this scan.
  Alias names are tracked conservatively within each file, without lexical scope resolution.
- Dynamic property names cannot be expanded into a complete list of env names.
  Computed reads on recognized env objects and rest copies are reported as `*`;
  dynamic paths through unrecognized objects, reflection and `eval` are not followed.

These limits need code review. They do not permit new baseline allowances.

## Launch-read ownership

Static scope: `packages/cezar/src/workflows/run.ts` and `workflows/run/**/*.ts`,
except `run/launch-read-resolver.ts`, tests and testkits. The single AST rule
`cez/launch-read-outside-resolver` replaces the eleven launch-read YAML rules.
It preserves their diagnostic message and has no baseline or ignored source site.

The rule checks launch fields through member access, static or dynamic computed access,
and destructuring; raw source capture in assignments, object members, copies and typed
patterns; root source type aliases; and source selector imports, exports and calls.
It resolves the nearest lexical value and type declarations, hoisted `var`, imported type
names, supported type views and transparent expression wrappers. One structural member
is supported, including class fields and constructor parameter properties. Lifecycle
observations of setup status, continuation origin/input id, queued-message length and
workflow presence keep their original exceptions.

This is bounded syntax analysis. It does not follow arbitrary aliases of `getRun()`
results or infer source types through nested structural paths of two or more member
accesses. The matrix keeps all 3456 documented-limit cells. It also keeps the generated
invalid cells and unrelated controls. `lint/launch-read/cases.json` preserves every
curated YAML case, and `ast-rules-launch-read.test.ts` runs them through RuleTester.

## Probe-then-release ports

Static scope: `cez/probe-release-port` checks local listener names in JavaScript
and TypeScript under `packages`, `scripts`, `.github/scripts` and `.ai/scripts`.
It rejects helpers which call `listen(0)`, capture `address()` or its `port`,
close that listener and return or resolve the captured port. Promise and socket
callbacks belong to the enclosing helper. Other functions stay separate.
Oxlint supplies the syntax tree; the rule follows no imports, dynamic property
names or values across helpers. The script-root regression test runs the rule through the oxlint CLI,
including its reasoned suppression handling, outside the normal package scan.

The listening process must bind port 0 and report its bound port. A listener
kept for requests and closed at teardown passes. Tests which need a declared
port before starting a process use the non-ephemeral exact-port pattern from
hearsay-tools/squawk#3648. A deliberate exception uses
`// oxlint-disable-next-line cez/probe-release-port -- <reason>`. No baseline.
