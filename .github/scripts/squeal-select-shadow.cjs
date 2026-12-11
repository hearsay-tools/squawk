'use strict';

// Shadow comparison for `squeal ci select` on pull requests (hearsay-tools/squeal spec 018 D37,
// D43 item 2). It reads the plan Squeal wrote, the selection `scripts/test-changed.mjs --ci --plan`
// makes for the same commit and base, and the files the runners discover at that commit, and
// writes what each would run. It decides nothing: the shards still run test-changed's selection.
// See docs/sdlc/ci.md § Squeal selection in shadow.
const fs = require('node:fs');
const path = require('node:path');

const UNIT_PROJECTS = ['server', 'contract', 'api-client', 'web'];
const LISTED = 40;

const readJson = (file) => {
  try { return { value: JSON.parse(fs.readFileSync(file, 'utf8')) }; }
  catch (error) { return { error: `${file}: ${error.message.split('\n')[0]}` }; }
};
const posix = (file) => file.split(path.sep).join('/');
const sorted = (set) => [...set].sort();

// Every file the plan knows, by project: selected or kept. A full project lists all its files as selected.
function planFiles(plan) {
  const byProject = new Map();
  for (const project of plan.projects ?? []) {
    const selected = new Set((project.selected ?? []).map((entry) => entry.path));
    byProject.set(project.project, { runner: project.runner, full: project.full === true, reasons: project.reasons ?? [],
      selected, kept: new Set(project.kept ?? []),
      selectedMs: (project.selected ?? []).reduce((sum, entry) => sum + (entry.estimatedMs ?? 0), 0) });
  }
  return byProject;
}

// The Vitest unit files test-changed runs: every discovered one when full, none on skip.
function testChangedFiles(selection, discovered) {
  if (selection.mode === 'full') return new Set(UNIT_PROJECTS.flatMap((project) => sorted(discovered.get(project) ?? [])));
  if (selection.mode !== 'changed') return new Set();
  const args = selection.args ?? [];
  return new Set(args.slice(args.indexOf('--') + 1).filter((arg) => !arg.startsWith('-')));
}

// `vitest list --filesOnly --json` rows plus the node:test files, by project, repository-relative.
function discoveredFiles(vitestRows, nodeTest, root) {
  const byProject = new Map();
  const add = (project, file) => {
    if (!byProject.has(project)) byProject.set(project, new Set());
    byProject.get(project).add(file);
  };
  for (const row of vitestRows) add(row.projectName, posix(path.relative(root, row.file)));
  for (const [project, files] of nodeTest) for (const file of files) add(project, file);
  return byProject;
}

// The files each `nodeTest` entry of squeal.config.json names at this commit.
function nodeTestFiles(config, root) {
  const entries = new Map();
  for (const entry of config.nodeTest ?? []) {
    const cwd = path.join(root, entry.cwd ?? '.');
    const files = fs.globSync(entry.include, { cwd, exclude: (file) => file.includes('node_modules') });
    entries.set(entry.name, files.map((file) => posix(path.relative(root, path.join(cwd, file)))));
  }
  return entries;
}

function difference(a, b) {
  return sorted(new Set([...a].filter((item) => !b.has(item))));
}

// Discovered files the plan neither selects nor keeps, and plan files no runner discovered.
function coverage(planned, discovered) {
  const unknown = [];
  const vanished = [];
  for (const [project, files] of discovered) {
    const entry = planned.get(project);
    for (const file of files) if (!entry?.selected.has(file) && !entry?.kept.has(file)) unknown.push(`${project}: ${file}`);
  }
  for (const [project, entry] of planned) {
    const files = discovered.get(project) ?? new Set();
    for (const file of [...entry.selected, ...entry.kept]) if (!files.has(file)) vanished.push(`${project}: ${file}`);
  }
  const newProjects = sorted(new Set([...discovered.keys()].filter((project) => !planned.has(project))));
  return { unknown: unknown.sort(), vanished: vanished.sort(), newProjects };
}

function compareShadow({ plan, testChanged, discovered }) {
  const planned = planFiles(plan);
  const planUnit = new Set(UNIT_PROJECTS.flatMap((project) => [...(planned.get(project)?.selected ?? [])]));
  const changedUnit = testChangedFiles(testChanged, discovered);
  const projects = sorted(new Set([...planned.keys(), ...discovered.keys()])).map((project) => {
    const entry = planned.get(project);
    return { project, runner: entry?.runner ?? 'unknown', full: entry?.full ?? null, reasons: entry?.reasons ?? [],
      selected: entry?.selected.size ?? 0, kept: entry?.kept.size ?? 0, discovered: discovered.get(project)?.size ?? 0,
      selectedSeconds: Math.round((entry?.selectedMs ?? 0) / 1000) };
  });
  return {
    format: 'squawk-select-shadow/1',
    plan: { full: plan.full === true, reasons: plan.reasons ?? [], exports: plan.exports ?? [] },
    testChanged: { mode: testChanged.mode, reason: testChanged.reason, files: changedUnit.size },
    projects,
    unit: { plan: planUnit.size, testChanged: changedUnit.size,
      both: [...planUnit].filter((file) => changedUnit.has(file)).length,
      onlyTestChanged: difference(changedUnit, planUnit), onlyPlan: difference(planUnit, changedUnit),
      emptyPlan: planUnit.size === 0 && changedUnit.size > 0 },
    discovery: coverage(planned, discovered),
  };
}

const list = (items) => items.slice(0, LISTED).map((item) => `- \`${item}\``).join('\n')
  + (items.length > LISTED ? `\n- … ${items.length - LISTED} more in the artifact` : '');

function exportLine(exports) {
  if (!exports.length) return 'no export';
  return exports.map((e) => `\`${String(e.commit).slice(0, 10)}\` (Squeal ${e.squealVersion}, ${e.distance} commits back)`).join(', ');
}

function renderSummary(result) {
  const { plan, testChanged, unit, discovery } = result;
  const lines = ['## Squeal selection in shadow', '',
    'Shadow only: the Vitest shards ran the selection of `scripts/test-changed.mjs`; this plan changed nothing.', '',
    `Plan: ${plan.full ? `**full** (${plan.reasons.join(', ') || 'no reason given'})` : 'selective'} against ${exportLine(plan.exports)}.`,
    `test-changed: **${testChanged.mode}**, ${testChanged.reason}.`, '',
    '| Project | Runner | Plan | Selected | Kept | Discovered | Selected s (est.) |', '|---|---|---|---:|---:|---:|---:|',
    ...result.projects.map((p) => `| ${p.project} | ${p.runner} | ${p.full === null ? 'absent' : p.full ? `full: ${p.reasons.join(', ')}` : 'selective'} | ${p.selected} | ${p.kept} | ${p.discovered} | ${p.selectedSeconds} |`),
    '', `Vitest unit files (${UNIT_PROJECTS.join(', ')}): plan ${unit.plan}, test-changed ${unit.testChanged}, both ${unit.both}.`];
  if (unit.emptyPlan) lines.push('', '> [!WARNING]\n> The plan selects no unit file where test-changed selects some.');
  // Against a selective test-changed, each such file is a possible false skip; against a full one, the saving.
  if (unit.onlyTestChanged.length) lines.push('', testChanged.mode === 'full'
    ? `### test-changed runs every unit file; the plan does not select ${unit.onlyTestChanged.length}`
    : `### test-changed runs, the plan does not select (${unit.onlyTestChanged.length}): examine each`, list(unit.onlyTestChanged));
  if (unit.onlyPlan.length) lines.push('', `### The plan runs, test-changed skips (${unit.onlyPlan.length})`, list(unit.onlyPlan));
  if (discovery.newProjects.length) lines.push('', `### Projects the plan does not know (${discovery.newProjects.length})`, list(discovery.newProjects));
  // A plan over an export without test patterns (Squeal before 0.1.786) does not see files the export left out.
  if (discovery.unknown.length) lines.push('', `### Discovered files the plan neither selects nor keeps (${discovery.unknown.length}): examine each`, list(discovery.unknown));
  if (discovery.vanished.length) lines.push('', `### Plan files no runner discovered (${discovery.vanished.length})`, list(discovery.vanished));
  return `${lines.join('\n')}\n`;
}

function main(argv) {
  const [planFile, testChangedFile, vitestListFile, outFile] = argv;
  if (!outFile) {
    console.error('usage: squeal-select-shadow.cjs <plan.json> <test-changed.json> <vitest-list.json> <comparison.json>');
    return 2;
  }
  const root = process.cwd();
  const inputs = [readJson(planFile), readJson(testChangedFile), readJson(vitestListFile), readJson(path.join(root, 'squeal.config.json'))];
  const failed = inputs.filter((input) => input.error);
  if (failed.length) {
    process.stdout.write(`## Squeal selection in shadow\n\nNo comparison: ${failed.map((input) => input.error).join('; ')}.\n`);
    return 0;
  }
  const [plan, testChanged, vitestRows, config] = inputs.map((input) => input.value);
  const discovered = discoveredFiles(vitestRows, nodeTestFiles(config, root), root);
  const result = compareShadow({ plan, testChanged, discovered });
  fs.writeFileSync(outFile, `${JSON.stringify(result, null, 2)}\n`);
  process.stdout.write(renderSummary(result));
  return 0;
}

if (require.main === module) process.exitCode = main(process.argv.slice(2));

module.exports = { compareShadow, discoveredFiles, renderSummary, testChangedFiles, main };
