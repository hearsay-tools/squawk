import '../built-in-wait-kinds.testkit.ts';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { LINT_PATHS, oxlintBin, oxlintProblems, staleEntries } from './run.ts';
import { DESIGN_SAMPLES } from './design-guardian.testkit.ts';
import { AST_RULES, RULES } from './plugin.ts';
import { checkRule } from './ast-rule.testkit.ts';
import { featurePath } from './screen-source.ts';
import { declaredRunnerIds } from './runner-id-branch.ts';
import { repoRoot } from './source-rule.ts';

/**
 * The `cez` rules as `npm run lint` runs them: the real oxlint binary and the real
 * `.oxlintrc.json`, over seeded files in a temporary tree laid out like the repository
 * (hearsay-tools/cezarion#2416). Each rule must report its seeded violation and pass its approved
 * exception, and every tool failure must fail lint.
 */
// bound: the shared fixture scan and separate config-failure scans each start oxlint; this
// guards a loaded host, and the runner's own 300 s process timeout stays the outer limit.
const OXLINT_TIMEOUT_MS = 120_000;

const config = JSON.parse(readFileSync(join(repoRoot, '.oxlintrc.json'), 'utf8')) as { jsPlugins: string[]; plugins: string[]; rules: Record<string, string | [string, object]> };
const plugin = join(repoRoot, 'packages/cezar/src/lint/plugin.ts');
// Scanner fixtures test cez exceptions independently of built-in policy.
const cezOnly = { ...config, plugins: [], overrides: [], rules: Object.fromEntries(Object.entries(config.rules).filter(([rule]) => rule.startsWith('cez/'))), jsPlugins: [plugin] };

function tree(files: Record<string, string>, oxlintrc: object = cezOnly): string {
  const root = mkdtempSync(join(tmpdir(), 'cez-lint-'));
  writeFileSync(join(root, '.oxlintrc.json'), JSON.stringify(oxlintrc));
  for (const [file, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), text);
  }
  return root;
}

const roots: string[] = [];
const seeded = (files: Record<string, string>, oxlintrc?: object) => {
  const root = tree(files, oxlintrc);
  roots.push(root);
  return root;
};
afterAll(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

// Every normal fixture shares one CLI startup. Keep its basename and scope, but give it
// a unique path so another fixture's diagnostic can never satisfy its assertion.
const fixtureFiles: Record<string, string> = {};
let fixtureFindings: string[] = [];
function registerFixture(file: string, source: string): [string, string] {
  const unique = `${dirname(file)}/fixture-${Object.keys(fixtureFiles).length}/${basename(file)}`;
  fixtureFiles[unique] = source;
  return [unique, source];
}
function fixtureCases(cases: [string, string][]): [string, string][] {
  return cases.map(([file, source]) => registerFixture(file, source));
}
const findingsFor = (file: string): string[] => fixtureFindings.filter(problem => problem.startsWith(`${file}:`));

/** Every runner id as array elements, read from the roster so a fixture never restates it. */
const ROSTER = declaredRunnerIds().map(id => `'${id}'`).join(', ');
const VITEST_ENV = `${'@'}vitest-environment`;

const VIOLATIONS: Record<string, [string, string]> = {
  'probe-release-port': ['packages/cezar/src/port-violation.test.ts', 'function port() { const s = createServer(); s.listen(0); const { port } = s.address(); s.close(); return port; }'],
  'attention-bucket-compare-outside-owner': ['packages/web/src/attention-violation.tsx', "const x = attention.bucket === 'waiting';\n"],
  'automations-capability-read-outside-owner': ['packages/web/src/capabilities-violation.tsx', '// oxlint-disable-next-line cez/no-plugin-feature-in-cockpit\nconst x = health.capabilities.automations;\n'],
  'capability-read-outside-owner': ['packages/web/src/reports-capability-violation.tsx', 'const x = health.capabilities.activity;\n'],
  'live-transport-outside-owner': ['packages/web/src/live-transport-violation.ts', "const ws = new WebSocket('ws://localhost');\n"],
  'no-json-stringify-shell': ['packages/cezar/src/shell-stringify-violation.ts', "execSync(`echo ${JSON.stringify(value)}`);\n"],
  'no-plugin-feature-in-cockpit': ['packages/web/src/plugin-feature-violation.ts', "import type { ReportsAppType } from '@open-mercato/cezar-api-client';\n"],
  'package-boundary-import': ['packages/cezar/src/cross-pkg-violation.ts', "import { x } from '../../contract/src/waits.ts';\n"],
  'subagent-children-outside-dock': ['packages/web/src/children-violation.tsx', 'const x = subagentChildren(turns, id);\n'],
  'test-enum-literal': ['packages/web/src/enum-violation.test.tsx', "const x = { status: 'done' };\n"],
  "agent-session-send-outside-handoff": ["packages/cezar/src/send-session.ts", "session.sendMessage(content);"],
  "ask-requested-read-outside-projection": ["packages/web/src/ask-reader.ts", "event.type === 'ask.requested';"],
  "detached-spawn-outside-helper": ["packages/cezar/src/detached-options.ts", "const options = { detached: true };"],
  "e2e-raw-run-seed": ["packages/web/e2e/raw-seed.e2e.ts", "writeFileSync('runs.json', '[]');"],
  "git-spawn-outside-helper": ["packages/cezar/src/raw-git.ts", "spawn('git', ['status']);"],
  "json-valid-outside-guard": ["packages/cezar/src/raw-json-guard.ts", "const sql = 'json_valid(summary)';"],
  "liveness-timer-outside-owner": ["packages/cezar/src/workflows/run/raw-timer.ts", "setTimeout(expire, 1000);"],
  "nudge-fact-write-outside-owner": ["packages/cezar/src/nudge-leak.ts", "const event = { kind: 'nudge-fact' };"],
  "outcome-write-outside-commit-outcome": ["packages/cezar/src/outcome-leak.ts", "run.automaticWakes = 2;"],
  "run-fact-write-outside-owner": ["packages/cezar/src/fact-leak.ts", "run.workflowCursor = undefined;"],
  "run-internals": ["packages/cezar/src/internals-leak.ts", "kit[\"runInternals\"]();"],
  "run-memory-field-outside-owner": ["packages/cezar/src/workflows/run/map-leak.ts", "class Part { #byRun = new Map(); }"],
  "run-search-field-list-outside-contract": ["packages/web/src/search-leak.ts", "const fields = [run.branch, run.workflow];"],
  "runner-class-outside-factory": ["packages/cezar/src/runner-leak.ts", "new PiRunner();"],
  "server-declared-validator-schema": ["packages/cezar/src/server/server.ts", "jsonZodValidator(z.object({}));"],
  "skills-read-outside-enabled-skills": ["packages/cezar/src/workflows/run/skills-reader.ts", "const { catalog } = state.skills;"],
  "skills-write-outside-load-run-skills": ["packages/cezar/src/workflows/run/skills-writer.ts", "skillsWrites.catalog(state.skills, []);"],
  "wait-kind-literal-outside-engine": ["packages/cezar/src/wait-kind-leak.ts", "kind === 'pr';"],
  "worktree-write-outside-manifest": ["packages/cezar/src/agent-config/seed.ts", "import { writeFile } from 'node:fs/promises';"],

  'active-run-autosave-write-outside-owner': ['packages/cezar/src/owner-autosave.ts', 'state.autosave as any;'],
  'active-run-boundary-write-outside-owner': ['packages/cezar/src/owner-boundary.ts', 'state.boundary as any;'],
  'active-run-children-write-outside-owner': ['packages/cezar/src/owner-children.ts', 'state.children as any;'],
  'active-run-input-write-outside-owner': ['packages/cezar/src/owner-input.ts', 'state.inputState as any;'],
  'active-run-session-write-outside-owner': ['packages/cezar/src/owner-session.ts', 'state.liveSession as any;'],
  'active-run-skills-write-outside-owner': ['packages/cezar/src/owner-skills.ts', 'state.skills as any;'],
  'active-run-usage-write-outside-owner': ['packages/cezar/src/owner-usage.ts', 'state.usage as any;'],
  'active-run-wait-write-outside-owner': ['packages/cezar/src/owner-wait.ts', 'state.waitIdentity as any;'],
  'active-run-literal': ['packages/cezar/src/literal.ts', 'const state: ActiveRun = {};'],
  'active-run-map-write': ['packages/cezar/src/workflows/map.ts', 'host.active.set(id, state);'],
  'launch-read-outside-resolver': ['packages/cezar/src/workflows/run/launch-read-violation.ts', 'input.model;\n'],
  'product-env-read': ['packages/cezar/src/env-reader.ts', 'const flag = process.env.HSQ_DRY_RUN;\n'],
  'test-home-write': ['packages/web/src/ambient-home.test.ts', `// ${VITEST_ENV} node\nwriteFileSync(join(cezarHomeDir(), 'config.json'), '{}');\n`],
  'home-boundary': ['packages/cezar/src/ambient-home.ts', 'cezarHomeDir();\n'],
  'unit-wait-discipline': ['packages/web/src/wait-violation.test.tsx', 'await sleep(5);\n'],
  'test-wait-discipline': ['packages/cezar/src/wait-violation.test.ts', 'await sleep(5);\n'],
  'card-2-contrast': ['packages/web/src/unsafe.tsx', '<p className="bg-card-2 text-danger text-xs">bad</p>'],
  'design-guardian': ['packages/web/src/design-violation.tsx', 'const value = "h-screen";\n'],
  'layer-import': ['packages/cezar/src/core/layer-leak.ts', "import { readSettings } from '../agent-config/service.ts';\n"],
  'contract-root-import': ['packages/cezar/src/a.ts', "import { runRecordSchema } from '@open-mercato/cezar-contract';\n"],
  'mock-lifecycle-boundary': ['packages/cezar/scripts/mock-boundary.mjs', "function watchdogStall() {}\n"],
  'mock-scenario-boundary': ['packages/cezar/scripts/mock-scenario-violation.mjs', "import { play } from './mock-scenario.mjs';\nconst x = 'mock:hold';\n"],
  'native-mock-source': ['packages/cezar/test/b.test.ts', "const text = readFileSync(adapter.mockBin, 'utf8');\n"],
  'page-shell-override': ['packages/web/src/routes/shell-override.tsx', 'export function BadRoute() { return <h1>Bad</h1> }\n'],
  'touch-target-spacing': ['packages/web/src/touch-spacing.ts', "export const ROW = 'flex min-h-11';\n"],
  'parity-runner-subset': ['packages/cezar/src/core/runner-group-parity.test.ts', "const held = new Set(['opencode', 'omp']);\n"],
  'regex-module-syntax': ['packages/cezar/src/lint/import-scan.testkit.ts', "const imports = /^import\\s+\\{/;\n"],
  'raw-query-setter': ['packages/web/src/c.tsx', "import { useSearchParams } from 'react-router';\nconst [p, setP] = useSearchParams();\n"],
  'run-fact-reader': ['packages/web/src/lib/d.ts', "const held = attention.label === 'usage limit';\n"],
  'run-history-reader': ['packages/cezar/src/raw-history.ts', 'const text = readFileSync(historyPaths(dir, id).plain);\n'],
  'runner-fact-combination': ['packages/cezar/src/workflows/run/fact-pair.ts', "function f(runner, id) {\n  return runner.systemPromptOnResume === 'resent' && RUNNER_FACTS[id].nativeAsk === 'none';\n}\n"],
  'runner-id-branch': ['packages/web/src/routes/runner-branch.ts', "export const held = (runner: string) => runner === 'omp';\n"],
  'runner-roster-literal': ['packages/web/src/lib/runner-roster.test.ts', `// ${VITEST_ENV} node\nconst all = [${ROSTER}];\n`],
  'undocumented-env-name': ['packages/cezar/scripts/e.mjs', "process.env.HSQ_NOT_DOCUMENTED_ANYWHERE = '1';\n"],
  'child-killed-read': ['packages/cezar/src/core/watchdog-killed.ts', "if (!child.killed) child.kill('SIGKILL');\n"],
  'run-store-testkit-import': ['packages/cezar/src/runs/kit-import.ts', "import { setRunStatus } from './run-store.testkit.ts';\n"],
  'runner-core-import': ['packages/cezar/src/runners/claude/kit-escape.ts', "// oxlint-disable-next-line cez/runner-folder-escape\nimport { productEnv } from '../../core/product-env.ts';\n"],
  'runner-folder-escape': ['packages/cezar/src/runners/claude/folder-escape.ts', "import { z } from 'zod';\n"],
  'feature-folder-escape': ['plugins/reports/src/escape.testkit.ts', "import { z } from 'zod';\n"],
  'bundled-feature-import': ['packages/cezar/src/server/feature-reach.ts', "import setup from '../features/jobs/index.ts';\n"],
  'test-unpinned-clock-date': ['packages/web/src/clock-violation.test.ts', `// ${VITEST_ENV} node\nconst at = '2026-10-27T00:00:00Z';\n`],
  'web-test-environment': ['packages/web/src/env-violation.test.ts', 'export const x = 1;\n'],
  'web-test-global-fetch': ['packages/web/src/fetch-stub-violation.test.ts', `// ${VITEST_ENV} node\nvi.stubGlobal('fetch', vi.fn());\n`],
  'stubborn-test-child': ['packages/cezar/src/stubborn-violation.test.ts', "spawn(process.execPath, ['-e', \"process.on('SIGTERM', () => {}); setInterval(() => {}, 1000)\"]);\n"],
  'github-ci-client-test-double': ['packages/cezar/src/github-double-violation.test.ts', 'class Double extends GithubCiClient {}\n'],
  'zod-schema-in-function': ['packages/cezar/src/runners/codex/zod-per-call.ts', "import { z } from '@hearsay-tools/squawk/plugin';\nexport const f = (v: unknown) => z.string().parse(v);\n"],
  'delegation-root-role-outside-rights': ['packages/cezar/src/root-role-leak.ts', "const isRoot = run.delegation?.role === 'root';\n"],
  'use-data-primitives': ['packages/web/src/routes/primitive-violation.tsx', "export function Bad({ sha }: { sha: string }) { return <span>{sha.slice(0, 8)}</span> }\n"],
};

/** Each approved exception, by the rule it exercises. None may produce a finding. */
const APPROVED: Record<string, string> = {
  'packages/cezar/src/lint/plain-text.test.ts': "const prose = /264 test files import the changed files/;\n",
  'packages/cezar/src/port-approved.test.ts': '// oxlint-disable-next-line cez/probe-release-port -- deliberate syntax fixture\nfunction port() { const s = createServer(); s.listen(0); const { port } = s.address(); s.close(); return port; }',
  'packages/cezar/src/workflows/run/launch-read-resolver.ts': 'const skills = state.skills.catalog;\n',
  'packages/cezar/src/env-approved.ts': "productEnv('DRY_RUN'); delete process.env.HSQ_DRY_RUN;",
  'packages/web/src/sandbox-home.test.ts': `// ${VITEST_ENV} node\nwriteFileSync(join(Home.sandbox(dir).root, 'config.json'), '{}');\n`,
  'packages/cezar/src/paths.ts': 'homedir();',
  'packages/cezar/src/index.ts': 'resolveHome({ purpose: "cli" });',
  'packages/cezar/vitest.setup.ts': 'process.env.HSQ_HOME = dir;',

  'packages/cezar/scripts/mock-scenario-approved.mjs': "import { play } from './mock-scenario.mjs';\nconst x = 'mock:backend-resume';\n",
  'packages/web/src/wait-approved.test.tsx': 'await sleep(5); // bound: a negative window\n',
  'packages/cezar/src/wait-approved.test.ts': 'await sleep(5); // bound: a negative window\n',
  'packages/web/src/routes/unknown-project.tsx': '<div className="bg-card-2"><span className="font-mono text-xs font-normal text-semantic-red">safe</span></div>',

  'packages/web/src/styles/index.ts': 'export const value = "h-dvh";',
  'packages/web/src/design-guardian.test.ts': `// ${VITEST_ENV} node\nconfirm();`,
  // contract-root-import: the listed barrel, and type imports anywhere.
  'packages/api-client/src/index.ts': "export * from '@open-mercato/cezar-contract';\n",
  'packages/web/src/f.ts': "import type { RunRecord } from '@open-mercato/cezar-contract';\ntype T = import('@open-mercato/cezar-api-client').X;\n",
  // native-mock-source: pointing the runner at the real mock.
  'packages/cezar/test/g.test.ts': 'process.env[adapter.binEnv] = adapter.mockBin;\n',
  // page-shell-override: named PageShell template without width/gutter overrides.
  'packages/web/src/routes/shell-approved.tsx': 'export function GoodRoute() { return <TablePage route="demo" density="full" className="@container">ok</TablePage> }\n',
  // parity-runner-subset: a one-runner shard, a per-runner reason table, and a group outside a parity file.
  'packages/cezar/src/workflows/waits-one-runner-parity.test.ts': "subagentCells(['pi']);\nconst reasons = [['pi', 'no child wire'], ['omp', 'no child frame']];\n",
  'packages/cezar/src/core/runner-group.test.ts': "for (const backend of ['codex', 'pi']) {}\n",
  // raw-query-setter: the baseline's reasoned exception, and a read-only tuple.
  'packages/web/src/routes/task-git/task-files.tsx': "import { useSearchParams } from 'react-router';\nconst [query, setQuery] = useSearchParams();\n",
  'packages/web/src/h.tsx': "import { useSearchParams } from 'react-router';\nconst [query] = useSearchParams();\n",
  // run-fact-reader: a listed reader, and a test spelling the hold as its oracle.
  'packages/web/src/lib/tasks-table.ts': 'const at = run.autoResumeAt;\n',
  'packages/cezar/src/i.test.ts': "until(() => run.status === 'waiting' && run.autoResumeAt !== undefined);\n",
  'packages/cezar/src/fixed-history-name.ts': 'readFileSync("prefix".concat("run.ndjson"));\n',
  'packages/cezar/src/runs/history-stream.ts': 'const paths = historyPaths(dir, id);\n',
  // runner-fact-combination: one fact per function, and a test outside its scope.
  'packages/cezar/src/workflows/run/fact-single.ts': "const a = runner => runner.systemPromptOnResume === 'resent';\nconst b = id => RUNNER_FACTS[id].nativeAsk;\n",
  'packages/cezar/src/workflows/run/fact-pair.test.ts': "it('x', () => { expect(runner.systemPromptOnResume).toBe(RUNNER_FACTS[id].nativeAsk); });\n",
  // runner-id-branch: the seam itself, a test and a message tag.
  'packages/cezar/src/core/runner-pick.ts': "const print = backend === 'omp';\n",
  'packages/web/src/routes/runner-branch.test.ts': `// ${VITEST_ENV} node\nconst print = backend === 'omp';\n`,
  'packages/web/src/routes/frame.ts': "switch (message.t) { case 'omp': break; }\n",
  // layer-import: a runner definition that loads its adapter, and a shell file that imports a feature.
  'packages/cezar/src/runners/pi/definition.ts': "const load = () => import('./pi-runner.ts');\n",
  'packages/cezar/src/server/layer-shell.ts': "import { readSettings } from '../agent-config/service.ts';\n",
  // runner-core-import: the runner kit's package entry, and a test that reaches outside its runner folder.
  'packages/cezar/src/runners/pi/kit-reader.ts': "import { productEnv } from '@hearsay-tools/squawk/plugin';\n",
  'packages/cezar/src/runners/pi/kit-reader.test.ts': "import { productEnv } from '../../core/product-env.ts';\n",
  // bundled-feature-import: a feature and its own testkit, and a test that reaches into one.
  'packages/cezar/src/features/jobs/inner.ts': "import { jobRunsIn } from './job.ts';\n",
  'packages/cezar/src/features/github/inner.testkit.ts': "import { githubForge } from './index.ts';\n",
  'packages/cezar/src/server/feature-reach.test.ts': "import { jobRunsIn } from '../features/jobs/job.ts';\nimport { githubForge } from '../features/github/index.ts';\n",
  // runner-folder-escape: node:*, kit subpaths, intra-folder URL/join/import, non-import.meta.url URLs, and .mjs runner files.
  'packages/cezar/src/runners/pi/self-contained.ts': "import { join } from 'node:path';\nimport { productEnv } from '@hearsay-tools/squawk/plugin/runtime';\nimport './pi-args.ts';\nconst ext = new URL('./extensions/x.mjs', import.meta.url);\nconst sub = join(here, 'extensions', 'x.mjs');\nconst other = new URL('../../dist/ci-wait/client.js', clientUrl);\n",
  'packages/cezar/src/runners/pi/extensions/self-contained.mjs': "import { existsSync } from 'node:fs';\nconst local = new URL('./helper.mjs', import.meta.url);\nexport default { existsSync, local };\n",
  // runner-roster-literal: a subset and a derived list. No file keeps a listed roster.
  'packages/web/src/lib/runner-subset.ts': "const some = ['codex', 'pi'];\nconst stored = [...BUILT_IN_RUNNER_IDS, 'claude-cli'];\n",
  // test-unpinned-clock-date: a pinned clock and a reasoned real clock.
  'packages/web/src/clock-pinned.test.ts': `// ${VITEST_ENV} node\nvi.setSystemTime(Date.parse('2026-10-27'));\n`,
  'packages/web/src/clock-real.test.ts': `// ${VITEST_ENV} node\n// real-clock: compares two fixed dates only\nconst at = new Date(Date.now() - 1000);\n`,
  // web-test-environment: explicit node and reasoned jsdom directives.
  'packages/web/src/env-node-approved.test.ts': `// ${VITEST_ENV} node\nexport const ok = 1;\n`,
  'packages/web/src/env-jsdom-approved.test.ts': `// ${VITEST_ENV} jsdom -- uses document\nexport const ok = 1;\n`,
  // web-test-global-fetch: installApiRoutes, non-fetch stubGlobal, and packages/web/src/test/ harness test.
  'packages/web/src/fetch-stub-approved.test.ts': `// ${VITEST_ENV} node\nvi.stubGlobal('ResizeObserver', class {});\ninstallApiRoutes([]);\n`,
  'packages/web/src/test/fetch-harness.test.ts': `// ${VITEST_ENV} node\nvi.stubGlobal('fetch', vi.fn());\n`,
  // undocumented-env-name: a documented name, a mock control, and a test.
  'packages/cezar/src/j.ts': "process.env.HSQ_DRY_RUN = '1'; env.HSQ_MOCK_ANYTHING = '1';\n",
  'packages/cezar/src/k.test.ts': 'const c = process.env.HSQ_NOT_DOCUMENTED_ANYWHERE;\n',
  // capability-read-outside-owner, live-transport-outside-owner, no-json-stringify-shell, no-plugin-feature-in-cockpit, package-boundary-import
  'packages/web/src/lib/capabilities.ts': 'const a = health.capabilities.activity;\n',
  'packages/web/src/lib/prompt-templates.ts': "const drop = 'create-automation'; const path = '/tasks/1/report/r1'; const ui = 'data-reports-dirty'; const cardPolicy = card.notify; const { notify } = card;\n",
  'packages/web/src/api/topic-socket.ts': 'const Ctor = globalThis.WebSocket;\n',
  'packages/web/src/api/global-events.tsx': 'const Ctor = globalThis.EventSource;\n',
  'packages/cezar/src/shell-stringify-approved.ts': "execSync(`echo ${shellQuote(value)}`);\n",
  'packages/cezar/src/pkg-boundary-approved.test.ts': "import { createSquawkClient } from '@open-mercato/cezar-api-client/client';\n",
  'packages/cezar/src/runs/task-rights.ts': "export const isFamily = (run: any) => run?.delegation?.role === 'root';\n",
};

// Fixtures sit at invented paths that layers.json does not place. Each one's own rule is the
// subject, so the no-layer reports are kept apart; one test below checks them.
const NO_LAYER = /^(\S+):1:1 cez\(layer-import\): \S+ has no layer\. /;
let noLayer: string[] = [];
let problems: string[] = [];
beforeAll(async () => {
  const original = { ...Object.fromEntries(Object.values(VIOLATIONS)), ...APPROVED, 'packages/cezar/src/broken.ts': 'let x = ;\n' };
  const files = { ...original, ...fixtureFiles };
  const all = await oxlintProblems(seeded(files), LINT_PATHS);
  noLayer = all.filter(problem => NO_LAYER.test(problem));
  fixtureFindings = all.filter(problem => !NO_LAYER.test(problem));
  // Tool/config errors and diagnostics without a seeded path must also fail the suite.
  expect(fixtureFindings.filter(problem => !Object.keys(files).some(file => problem.startsWith(`${file}:`)))).toEqual([]);
  problems = fixtureFindings.filter(problem => Object.keys(original).some(file => problem.startsWith(`${file}:`)));
}, OXLINT_TIMEOUT_MS);

describe('the cez rules under oxlint', () => {
  it('turns every cez rule on, and every other entry is a known built-in', () => {
    const cez = Object.entries(config.rules).filter(([rule]) => rule.startsWith('cez/'));
    expect(cez.map(([rule]) => rule).sort()).toEqual(RULES.map((rule) => `cez/${rule.name}`).sort());
    expect(cez.map(([, severity]) => severity)).toEqual(RULES.map(() => 'error'));
    const catalog = JSON.parse(execFileSync(process.execPath, [oxlintBin(), '--rules', '-f', 'json'], { encoding: 'utf8' })) as Array<{ scope: string; value: string }>;
    const known = new Set(catalog.map(({ scope, value }) => scope === 'eslint' ? value : `${scope}/${value}`));
    for (const rule of Object.keys(config.rules).filter((name) => !name.startsWith('cez/'))) expect(known.has(rule)).toBe(true);
  });

  it.each(Object.entries(VIOLATIONS))('%s reports its seeded violation with file, line and rule', (rule, [file]) => {
    expect(problems.filter((p) => p.startsWith(`${file}:`))).toEqual([expect.stringMatching(new RegExp(`^${file.replaceAll('.', '\\.')}:\\d+:\\d+ cez\\(${rule}\\): .+(?:hearsay-tools/(?:cezarion|squawk)#|open-mercato/cezar#)`))]);
  });

  it('passes every approved exception', () => {
    expect(problems.filter((p) => Object.keys(APPROVED).some((file) => p.startsWith(`${file}:`)))).toEqual([]);
  });

  it.each(fixtureCases([
    ['packages/web/src/webhooks-client-get.ts', "client.api.v1.projects[':projectId'].webhooks.$get({ param: { projectId } });\n"],
    ['packages/web/src/webhooks-client-notify.ts', "client.api.v1.p[':projectId'].runs[':id'].notify.$post({ param: { id }, json: {} });\n"],
    ['packages/web/src/webhooks-barrel-types.ts', "import type { ProjectWebhook } from '@open-mercato/cezar-api-client';\n"],
    ['packages/web/src/webhooks-routes-schema.ts', "import type { WebhooksRoutesSchema } from '@open-mercato/cezar-api-client';\n"],
    ['packages/web/src/webhooks-trigger-type.ts', "import type { WebhookTrigger } from '@open-mercato/cezar-api-client';\n"],
    ['packages/web/src/webhooks-triggers-const.ts', "// oxlint-disable-next-line cez/contract-root-import\nimport { WEBHOOK_TRIGGERS } from '@open-mercato/cezar-contract';\n"],
    ['packages/web/src/webhooks-triggers-subpath.ts', "import { WEBHOOK_TRIGGERS } from '@open-mercato/cezar-api-client/contract/attention-constants';\n"],
    ['packages/web/src/webhooks-notify-body.ts', 'const body = { notify: true };\n'],
    ['packages/web/src/webhooks-notify-read.ts', 'const enabled = task.notify;\n'],
  ]))('oxlint refuses Webhooks typed client calls, barrel types, and notify leaks in %s', (file) => {
    expect(findingsFor(file)).toEqual([expect.stringContaining('cez(no-plugin-feature-in-cockpit)')]);
  }, OXLINT_TIMEOUT_MS);

  it.each(fixtureCases([
    ['packages/cezar/src/server/feature-reach.testkit.ts', "import { githubForge } from '../../features/github/index.ts';\n"],
  ]))('oxlint refuses shared testkit imports into a bundled feature in %s', (file) => {
    expect(findingsFor(file)).toEqual([expect.stringContaining('cez(bundled-feature-import)')]);
  }, OXLINT_TIMEOUT_MS);

  it.each(fixtureCases([
    'readFileSync(this.eventsPath(id))',
    'readFileSync(`${id}.ndjson`)',
    'readFileSync(id + ".ndjson.br")',
    'readFileSync(id\n + ".ndjson")',
    'readFileSync(id + (".ndjson"))',
    'readFileSync(`${id}.ndjson` /* explanation */ + ".br")',
    'readFileSync(`${id}.ndjson${compressed ? ".br" : ""}`)',
    'readFileSync(`${id}${".ndjson"}`)',
    'readFileSync(prefix.concat(runId, ".ndjson"))',
    'readFileSync(`${id}` + ".ndjson")',
    'import { historyPaths as pathsForRun } from "./runs/history-file.ts"; readFileSync(pathsForRun(dir, id).plain);',
  ].map(source => ['packages/cezar/src/raw.ts', source])))('refuses direct transcript access under oxlint in %s: %s', (file) => {
    const result = findingsFor(file);
    expect(result).toEqual([expect.stringContaining('cez(run-history-reader)')]);
  }, OXLINT_TIMEOUT_MS);

  it.each(fixtureCases([
    ['packages/cezar/src/ambient.ts', 'resolveHome({ purpose: "cli" });'],
    ['packages/cezar/src/ambient.ts', 'homedir();'],
    ...[
      'os.homedir()',
      'os["homedir"]()',
      'import { homedir as h } from "node:os"; h()',
      'const { homedir: h } = os; h()',
      '(0, os.homedir)()',
      'const h = (0, os.homedir); h()',
      'os.homedir.call(null)',
      'os.homedir.apply(null, [])',
      'const h = os.homedir.call; h(null)',
      'os.homedir?.()',
      'os?.homedir()',
      'os?.homedir?.()',
      'const h = os?.homedir; h?.()',
      'os.homedir.bind(null)()',
      'const h = os.homedir.bind(null); h()',
      'os?.homedir.bind?.(null)?.()',
      'Reflect.apply(os.homedir, null, [])',
      'Reflect["apply"]((0, os["homedir"]), null, [])',
      'Reflect.apply?.(os?.homedir, null, [])',
      'const h = os.homedir; Reflect.apply(h, null, [])',
      '(os.homedir as (() => string))()',
      'os.homedir!()',
    ].map((source): [string, string] => {
      return ['packages/cezar/src/ambient.ts', source];
    }),
    ...[
      "process.env.HSQ_HOME = dir",
      "process.env[\"HSQ_HOME\"] = dir",
      "process[\"env\"].HSQ_HOME ||= dir",
      "(process.env.HSQ_HOME as string) = dir",
      "delete process.env.HSQ_HOME",
      "process.env.HSQ_HOME++",
      "vi.stubEnv(\"HSQ_HOME\", dir)",
      "vi[\"stubEnv\"](\"HSQ_HOME\", dir)",
      "vi.stubEnv?.('HSQ_HOME', dir)",
      "vi?.stubEnv('HSQ_HOME', dir)",
      "[process.env.HSQ_HOME] = [dir]",
      "({ a: process.env.HSQ_HOME } = source)",
      "({ a: [process.env.HSQ_HOME = dir] } = source)",
      "[...process.env.HSQ_HOME] = dirs",
      "({ ...process.env.HSQ_HOME } = source)",
      "for (process.env.HSQ_HOME of dirs) {}",
      "for (process.env.HSQ_HOME in dirs) {}",
      "for ([process.env[\"HSQ_HOME\"]] of dirs) {}",
      "delete process?.env?.[\"HSQ_HOME\"]",
      "Object.assign(process.env, { HSQ_HOME })",
      "Object.assign(process[\"env\"], {}, { [\"HSQ_HOME\"]: dir })",
      "Reflect.set(process.env, \"HSQ_HOME\", dir)",
      "Reflect.defineProperty(process.env, \"HSQ_HOME\", { value: dir })",
      "Object.defineProperty(process.env, \"HSQ_HOME\", { value: dir })",
    ].map((source): [string, string] => {
      return ['packages/cezar/src/ambient.test.ts', source];
    }),
  ]))('oxlint refuses ambient home access in %s: %s', (file) => {
    expect(findingsFor(file)).toEqual([expect.stringContaining('cez(home-boundary)')]);
  }, OXLINT_TIMEOUT_MS);

  it.each(fixtureCases(['"HSQ_HOME"', '`HSQ_HOME`', '"HSQ_" + "HOME"'].flatMap(key => {
    return [
      `vi.stubEnv(${key}, dir)`,
      `process.env[${key}] = dir`,
      `delete process.env[${key}]`,
      `process.env[${key}]++`,
      `Object.assign(process.env, { [${key}]: dir })`,
      `Reflect.set(process.env, ${key}, dir)`,
      `Reflect.defineProperty(process.env, ${key}, { value: dir })`,
      `Object.defineProperty(process.env, ${key}, { value: dir })`,
    ];
  }).map(source => ['packages/cezar/src/ambient.test.ts', source])))('oxlint rejects static selection keys in %s: %s', file => {
    expect(findingsFor(file)).toEqual([expect.stringContaining('cez(home-boundary)')]);
  }, OXLINT_TIMEOUT_MS);

  it.each(fixtureCases([
    'os["homedir"]()',
    'os[`homedir`]()',
    'os["home" + "dir"]()',
    'homes[`resolveHome`]()',
    'homes["resolve" + "Home"]()',
    'paths[`cezarHomeDir`]()',
    'paths["cezar" + "HomeDir"]()',
  ].map(source => ['packages/cezar/src/ambient.ts', source])))('oxlint rejects static callee keys in %s: %s', file => {
    expect(findingsFor(file)).toEqual([expect.stringContaining('cez(home-boundary)')]);
  }, OXLINT_TIMEOUT_MS);

  it.each(fixtureCases([
    'vi[`stubEnv`]("HSQ_HOME", dir)',
    'vi["stub" + "Env"]("HSQ_HOME", dir)',
    'process[`env`].HSQ_HOME = dir',
    'process["en" + "v"].HSQ_HOME = dir',
  ].map(source => ['packages/cezar/src/ambient.test.ts', source])))('oxlint rejects static selection path keys in %s: %s', file => {
    expect(findingsFor(file)).toEqual([expect.stringContaining('cez(home-boundary)')]);
  }, OXLINT_TIMEOUT_MS);

  it.each(fixtureCases([
    'process.env[name] = dir',
    'process.env[`HSQ_${suffix}`] = dir',
    'process.env["HSQ_" + suffix] = dir',
    'Reflect.set(process.env, name, dir)',
    'Object.assign(process.env, { [name]: dir })',
    'vi.stubEnv(HSQ_HOME, dir)',
  ].map(source => ['packages/cezar/src/ambient.test.ts', source])))('oxlint leaves unresolved keys outside the static rule in %s: %s', file => {
    expect(findingsFor(file)).toEqual([]);
  }, OXLINT_TIMEOUT_MS);

  it.each(fixtureCases([
    ['packages/cezar/src/runners/pi/url-escape.ts', "const u = new URL('../../../scripts/x.mjs', import.meta.url);\n"],
    ['packages/cezar/src/runners/claude/path-escape.ts', "import { resolve as resolvePath } from 'node:path';\nconst p = resolvePath(here, '..', '..', '..', 'scripts', 'mock-claude.mjs');\n"],
    ['packages/cezar/src/runners/pi/extensions/script-url-escape.mjs', "const u = new URL('../../../../scripts/x.mjs', import.meta.url);\n"],
    ['packages/cezar/src/runners/pi/extensions/script-import-escape.mjs', "import { x } from '../../../other/x.mjs';\n"],
    ['packages/cezar/src/runners/codex/pkg-escape.ts', "const mod = await import('zod');\n"],
  ]))('oxlint refuses runner folder escape in %s: %s', (file) => {
    expect(findingsFor(file)).toEqual([expect.stringContaining('cez(runner-folder-escape)')]);
  }, OXLINT_TIMEOUT_MS);

  it('reports a cezar source with no layer at its first line, and a layered one not', () => {
    expect(noLayer).toContainEqual('packages/cezar/src/send-session.ts:1:1 cez(layer-import): send-session.ts has no layer. Add it to packages/cezar/src/lint/layers.json (ADR 0065)');
    expect(noLayer.filter(problem => problem.startsWith('packages/cezar/src/runners/') || problem.startsWith('packages/web/'))).toEqual([]);
  });

  it.each(fixtureCases([['packages/cezar/src/core/Bad_Name.ts', 'export const a = 1;\n']]))('oxlint refuses a name that is not kebab-case in %s', (file) => {
    expect(findingsFor(file)).toEqual([`${file}:1:1 cez(kebab-filenames): "Bad_Name.ts" must use kebab-case (lowercase letters, digits, hyphens and dots)`]);
  }, OXLINT_TIMEOUT_MS);

  it('fails a file oxlint cannot parse', () => {
    expect(problems).toContainEqual(expect.stringMatching(/^packages\/cezar\/src\/broken\.ts:1:\d+ oxlint: /));
  });

  it.each([
    ['src/a.ts', 'a.ts'], ['src/screen/a.tsx', 'screen-src/a.tsx'], ['test/a.test.ts', 'a.test.ts'], ['test/a.test.tsx', 'screen-src/a.test.tsx'],
  ])('refuse in plugins/reports/%s the code they refuse in a bundled feature', (file, bundled) => {
    // Their samples depend on the folder; plugin-packages.test.ts covers both.
    const ownCases = ['bundled-feature-import', 'feature-folder-escape'];
    const refused = (path: string) => AST_RULES.filter(rule => !ownCases.includes(rule.name) && rule.applies(featurePath(path), path)
      && checkRule(rule, path, VIOLATIONS[rule.name]?.[1] ?? '').length > 0).map(rule => rule.name);
    const expected = refused(`packages/cezar/src/features/webhooks/${bundled}`);
    expect(expected.length).toBeGreaterThan(5);
    expect(refused(`plugins/reports/${file}`)).toEqual(expected);
  });

  it('reports nothing else', () => {
    expect(problems).toHaveLength(Object.keys(VIOLATIONS).length + 1);
  });
});

describe('lint fails closed', () => {
  it('when the plugin does not load', { timeout: OXLINT_TIMEOUT_MS }, async () => {
    const root = seeded({ 'packages/cezar/src/core/a.ts': 'export const a = 1;\n' }, { ...cezOnly, jsPlugins: ['./missing-plugin.ts'] });
    expect(await oxlintProblems(root, ['packages'])).toEqual([expect.stringMatching(/^oxlint failed \(exit \d+\): /)]);
  });

  it('when the config leaves a cez rule off', { timeout: OXLINT_TIMEOUT_MS }, async () => {
    const rules = { ...cezOnly.rules, 'cez/run-fact-reader': 'off' };
    const root = seeded({ 'packages/cezar/src/core/a.ts': 'export const a = 1;\n' }, { ...cezOnly, rules });
    expect(await oxlintProblems(root, ['packages'])).toEqual([`oxlint ran ${RULES.length - 1} rules, but .oxlintrc.json turns on ${RULES.length} (${RULES.length} cez + 0 built-in)`]);
  });

  it('runs an explicitly listed built-in rule', { timeout: OXLINT_TIMEOUT_MS }, async () => {
    const root = seeded({ 'packages/cezar/src/core/a.ts': 'debugger;\n' }, { ...cezOnly, rules: { ...cezOnly.rules, 'no-debugger': 'error' } });
    expect(await oxlintProblems(root, ['packages'])).toEqual([expect.stringContaining('eslint(no-debugger)')]);
  });

  it('runs the configured vitest built-in rules', { timeout: OXLINT_TIMEOUT_MS }, async () => {
    const vitestConfig = {
      ...cezOnly,
      plugins: ['vitest'],
      rules: {
        ...cezOnly.rules,
        'vitest/no-disabled-tests': 'error',
        'vitest/no-focused-tests': 'error',
        'vitest/require-awaited-expect-poll': 'error',
        'vitest/valid-expect': ['error', { maxArgs: 2 }],
      },
    };
    const root = seeded({
      'packages/cezar/src/core/bad.test.ts': [
        "import { expect, it } from 'vitest';",
        "it.only('focused', () => { expect(1).toBe(1); });",
        "it.skip('disabled', () => { expect(1).toBe(1); });",
        "it('unawaited', async () => {",
        '  expect.poll(() => 1).toBe(1);',
        '  expect(Promise.resolve(1)).resolves.toBe(1);',
        '});',
      ].join('\n'),
    }, vitestConfig);
    const result = await oxlintProblems(root, ['packages']);
    expect(result).toEqual(expect.arrayContaining([
      expect.stringContaining('vitest(no-focused-tests)'),
      expect.stringContaining('vitest(no-disabled-tests)'),
      expect.stringContaining('vitest(require-awaited-expect-poll)'),
      expect.stringContaining('vitest(valid-expect)'),
    ]));
  });

  it('when a built-in plugin is missing', { timeout: OXLINT_TIMEOUT_MS }, async () => {
    const root = seeded({ 'packages/cezar/src/core/a.ts': 'export const a = 1;\n' }, { ...cezOnly, rules: { ...cezOnly.rules, 'unicorn/no-new-array': 'error' } });
    expect(await oxlintProblems(root, ['packages'])).toEqual([
      '.oxlintrc.json: built-in rule unicorn/no-new-array requires plugin unicorn in plugins',
      `oxlint ran ${RULES.length} rules, but .oxlintrc.json turns on ${RULES.length + 1} (${RULES.length} cez + 1 built-in)`,
    ]);
  });

  it('when a category can add implicit rules', { timeout: OXLINT_TIMEOUT_MS }, async () => {
    const root = seeded({ 'packages/cezar/src/core/a.ts': 'export const a = 1;\n' }, { ...cezOnly, categories: { correctness: 'error' } });
    expect(await oxlintProblems(root, ['packages'])).toContain('.oxlintrc.json: category correctness must be off; list built-in rules explicitly');
  });

});

describe('stale entries', () => {
  const lists = {
    'packages/web/src/test/card-2-contrast.baseline.json': JSON.stringify(['gone.tsx: <p className="bg-card-2 text-danger">']),
    'packages/cezar/src/lint/contract-root-import.baseline.json': JSON.stringify({ files: { 'packages/api-client/src/index.ts': 'barrel', 'packages/web/src/gone.ts': 'gone' } }),
    'packages/cezar/src/lint/run-history-readers.json': JSON.stringify({ entries: [] }),
    'packages/cezar/src/lint/home-readers.baseline.json': JSON.stringify({ entries: [] }),
    'packages/cezar/src/lint/runner-id-branch.baseline.json': JSON.stringify({ entries: [] }),
    'packages/cezar/src/lint/runner-roster-literal.baseline.json': JSON.stringify({ entries: [] }),
    'packages/cezar/src/lint/test-unpinned-clock-date.baseline.json': JSON.stringify({ files: { 'packages/web/src/gone.test.ts': 2 } }),
    'packages/cezar/src/lint/web-test-global-fetch.baseline.json': JSON.stringify({ files: { 'packages/web/src/gone.test.ts': 2 } }),
    'packages/cezar/src/lint/layers.json': JSON.stringify({ layers: {} }),
    'packages/cezar/src/lint/runner-core-import.baseline.json': JSON.stringify({ entries: [] }),
    'packages/cezar/src/lint/feature-folder-escape/jobs.baseline.json': JSON.stringify({ entries: [] }),
    'packages/cezar/src/features/webhooks/index.ts': 'export default {};',
    'packages/cezar/src/lint/runner-folder-escape/pi.baseline.json': JSON.stringify({
      entries: [{ file: 'packages/cezar/src/runners/pi/gone.ts', kind: 'package', target: 'zod', count: 1 }],
    }),
    'packages/cezar/src/lint/resume-time-readers.json': JSON.stringify({ files: { 'packages/web/src/lib/reads.ts': 'reads', 'packages/web/src/lib/stopped.ts': 'stopped' } }),
    'packages/web/src/test/search-params-discipline.baseline.json': JSON.stringify({ sites: [{ file: 'routes/x.tsx', site: '[query, setQuery] = useSearchParams()', reason: 'r' }] }),
    'packages/api-client/src/index.ts': "export * from '@open-mercato/cezar-contract';\n",
    'packages/web/src/lib/reads.ts': 'const at = run.autoResumeAt;\n',
    'packages/web/src/lib/stopped.ts': 'const at = run.startedAt;\n',
    'packages/web/src/routes/x.tsx': "import { useSearchParams } from 'react-router';\nconst [query] = useSearchParams();\n",
  };

  it('name every exemption, reader and baseline entry that no longer matches', () => {
    expect(staleEntries(seeded(lists))).toEqual([
      'packages/cezar/src/lint/contract-root-import.baseline.json cez/contract-root-import: packages/web/src/gone.ts no longer imports a contract root at runtime; remove its exemption',
      'packages/cezar/src/lint/resume-time-readers.json cez/run-fact-reader: packages/web/src/lib/stopped.ts no longer reads autoResumeAt; remove it from the list',
      'packages/cezar/src/lint/runner-folder-escape/pi.baseline.json cez/runner-folder-escape: stale or invalid entry packages/cezar/src/runners/pi/gone.ts [package] → zod (lists 1, the file has 0); lower the count or remove the entry',
      'packages/cezar/src/lint/feature-folder-escape/webhooks.baseline.json cez/feature-folder-escape: missing baseline file for bundled feature webhooks',
      'packages/cezar/src/lint/test-unpinned-clock-date.baseline.json cez/test-unpinned-clock-date: stale or invalid entry packages/web/src/gone.test.ts (2); remove it',
      'packages/cezar/src/lint/web-test-global-fetch.baseline.json cez/web-test-global-fetch: stale or invalid entry packages/web/src/gone.test.ts (2); remove it',
      'packages/web/src/test/search-params-discipline.baseline.json cez/raw-query-setter: routes/x.tsx no longer has [query, setQuery] = useSearchParams(); remove the entry',
      'packages/web/src/test/card-2-contrast.baseline.json cez/card-2-contrast: stale entry gone.tsx: <p className="bg-card-2 text-danger">. Fix new sites; remove fixed entries from the baseline. Never add allowances. (hearsay-tools/cezarion#1133, hearsay-tools/cezarion#2423).',
    ]);
  });

  it('pass the repository as it is', () => {
    expect(staleEntries()).toEqual([]);
  });
});

// Each original guardian rule runs through the real oxlint adapter, including e2e scope.
it.each(Object.entries(DESIGN_SAMPLES).map(([name, token]) => {
  const file = name === 'fixture-serve-must-pin-hsq-home' ? 'packages/web/e2e/design.e2e.ts' : 'packages/web/src/design.tsx';
  return [name, ...registerFixture(file, `// first line\nconst token = "${token}";`)] as const;
}))('oxlint runs guardian %s', (name, file) => {
  const result = findingsFor(file);
  expect(result).toEqual([expect.stringContaining(`${file}:2:`)]);
  expect(result[0]).toContain(`${name} —`);
}, OXLINT_TIMEOUT_MS);
