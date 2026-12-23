import { staleProductEnvReads } from './product-env-read.ts';
import { staleHomeReaders } from './home-boundary.ts';
import { externalTestHomeProblems } from './test-home-repository.ts';
import { scriptGhPrViewProblems } from './script-gh-pr-view.ts';
import { gitPseudorefUpdateProblems } from './git-pseudoref-update.ts';
import { guardianCssProblems } from './design-guardian-css.ts';
import { serverWaitProblems, unitWaitProblems } from './wait-discipline-runner.ts';
import { execFile } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { readExemptions, scanRootImports } from './contract-root-import.ts';
import { baselineFile as contrastBaselineFile, readContrastBaseline, scan as scanContrast, paletteSurfaces } from './card-2-contrast.ts';
import { contractShimProblems } from './contract-shims.ts';
import { kebabFilenameProblems } from './kebab-filenames.ts';
import { RULES } from './plugin.ts';
import { compareSetters, readSetterBaseline, scanSetters, WEB_SRC } from './raw-query-setter.ts';
import { readReaders, readsResumeTime } from './run-fact-reader.ts';
import { historyAccesses, historyReadersFile, readHistoryReaders } from './run-history-reader.ts';
import { staleRunnerIdBranches } from './runner-id-branch.ts';
import { layerMapProblems } from './layer-import.ts';
import { staleRunnerRosters } from './runner-roster-literal.ts';
import { staleRunnerCoreImports } from './runner-core-import.ts';
import { staleRunnerFolderEscapes } from './runner-folder-escape.ts';
import { staleFeatureFolderEscapes } from './feature-folder-escape.ts';
import { staleClockDates } from './test-unpinned-clock-date.ts';
import { staleWebTestGlobalFetches } from './web-test-global-fetch.ts';
import { formatVanishedCopyAbsenceAdvisory, scanVanishedCopyAbsence } from './vanished-copy-absence.ts';
import { repoRoot } from './source-rule.ts';

/**
 * `npm run lint` (hearsay-tools/cezarion#2416): the repository's own rules, as one command that
 * fails closed. It runs oxlint with the `cez` plugin, then the checks that need the whole
 * repository: an exemption, a reader-list entry or
 * a baseline entry that no longer names a match is stale and must go. Any tool, plugin or parse
 * error is a failure, never a pass. `plugin.ts` registers each oxlint rule.
 */

/** The directories oxlint reads. Each rule narrows them to its own scope (`applies`). */
export const LINT_PATHS = ['packages', 'plugins'];

// bound: a hang guard, not a wait. Oxlint reads every package source in a few seconds on an idle
// host; this leaves room for one loaded many times over.
const RUN_TIMEOUT_MS = 300_000;
const MAX_OUTPUT_BYTES = 64 * 1024 * 1024;

interface Run { code: number; stdout: string; stderr: string }

async function run(file: string, args: string[], cwd: string): Promise<Run> {
  try {
    const { stdout, stderr } = await promisify(execFile)(file, args, { cwd, encoding: 'utf8', maxBuffer: MAX_OUTPUT_BYTES, timeout: RUN_TIMEOUT_MS });
    return { code: 0, stdout, stderr };
  } catch (error) {
    const failed = error as Partial<Run> & { message?: string };
    if (typeof failed.code === 'number') return { code: failed.code, stdout: failed.stdout ?? '', stderr: failed.stderr ?? '' };
    throw error;
  }
}

/** The oxlint CLI this checkout installed. */
export function oxlintBin(): string {
  const manifest = createRequire(import.meta.url).resolve('oxlint/package.json');
  return join(dirname(manifest), 'bin/oxlint');
}

interface OxlintDiagnostic {
  message: string;
  code?: string;
  filename: string;
  labels?: Array<{ span: { line: number; column: number } }>;
}

interface OxlintConfig {
  categories?: Record<string, string | number>;
  plugins?: string[];
  rules?: Record<string, string | number | [string | number, ...unknown[]]>;
}

/** Categories stay off so an oxlint upgrade cannot silently add policy. */
function configuredRules(cwd: string, config: string): { builtIns: number; problems: string[] } {
  const settings = JSON.parse(readFileSync(resolve(cwd, config), 'utf8')) as OxlintConfig;
  const problems: string[] = [];
  for (const [category, severity] of Object.entries(settings.categories ?? {})) {
    if (severity !== 'off') problems.push(`${config}: category ${category} must be off; list built-in rules explicitly`);
  }
  let builtIns = 0;
  for (const [rule, entry] of Object.entries(settings.rules ?? {})) {
    const severity = Array.isArray(entry) ? entry[0] : entry;
    if (rule.startsWith('cez/') || severity === 'off' || severity === 0) continue;
    builtIns += 1;
    const plugin = rule.includes('/') ? rule.split('/')[0] : 'eslint';
    if (plugin !== 'eslint' && !settings.plugins?.includes(plugin!)) {
      problems.push(`${config}: built-in rule ${rule} requires plugin ${plugin} in plugins`);
    }
  }
  return { builtIns, problems };
}

/**
 * Oxlint's findings in `cwd`, one line each. Exit 0 or 1 with a JSON report is a result; anything
 * else, or a report that ran another number of rules than configured, is a tool failure.
 */
export async function oxlintProblems(cwd: string, paths: string[], config = '.oxlintrc.json'): Promise<string[]> {
  const result = await run(process.execPath, [oxlintBin(), '-c', config, '-f', 'json', ...paths], cwd);
  let report: { diagnostics: OxlintDiagnostic[]; number_of_rules?: number } | undefined;
  try {
    report = JSON.parse(result.stdout) as typeof report;
  } catch {
    report = undefined;
  }
  if ((result.code !== 0 && result.code !== 1) || !Array.isArray(report?.diagnostics)) {
    return [`oxlint failed (exit ${result.code}): ${`${result.stderr}${result.stdout}`.trim() || 'no output'}`];
  }
  const problems = report.diagnostics.map((d) => {
    const at = d.labels?.[0]?.span;
    // A diagnostic without a rule code is oxlint's own: a parse error or a plugin failure.
    return `${d.filename}${at ? `:${at.line}:${at.column}` : ''} ${d.code ?? 'oxlint'}: ${d.message}`;
  });
  const configured = configuredRules(cwd, config);
  problems.push(...configured.problems);
  const expected = RULES.length + configured.builtIns;
  if (report.number_of_rules !== expected) {
    problems.push(`oxlint ran ${report.number_of_rules ?? 'no'} rules, but ${config} turns on ${expected} (${RULES.length} cez + ${configured.builtIns} built-in)`);
  }
  if (result.code === 1 && problems.length === 0) problems.push(`oxlint exited 1 without a finding: ${result.stderr.trim()}`);
  return problems;
}

const EXEMPTIONS = 'packages/cezar/src/lint/contract-root-import.baseline.json';
const READERS = 'packages/cezar/src/lint/resume-time-readers.json';
const SETTERS = 'packages/web/src/test/search-params-discipline.baseline.json';

/** Entries in the rules' exemption lists and baselines under `root` that no longer name a match. */
export function staleEntries(root = repoRoot): string[] {
  const source = (file: string) => (existsSync(join(root, file)) ? readFileSync(join(root, file), 'utf8') : undefined);
  const problems: string[] = [];
  for (const file of Object.keys(readExemptions(join(root, EXEMPTIONS)))) {
    const text = source(file);
    if (text === undefined || scanRootImports(file, text).length === 0) {
      problems.push(`${EXEMPTIONS} cez/contract-root-import: ${file} no longer imports a contract root at runtime; remove its exemption`);
    }
  }
  for (const file of Object.keys(readReaders(join(root, READERS)))) {
    const text = source(file);
    if (text === undefined || !readsResumeTime(text)) {
      problems.push(`${READERS} cez/run-fact-reader: ${file} no longer reads autoResumeAt; remove it from the list`);
    }
  }
  problems.push(...staleHistoryReaders(root), ...staleHomeReaders(root), ...staleRunnerIdBranches(root), ...staleRunnerRosters(root), ...staleRunnerCoreImports(root), ...staleRunnerFolderEscapes(root), ...staleFeatureFolderEscapes(root), ...staleClockDates(root), ...staleWebTestGlobalFetches(root));
  const baseline = readSetterBaseline(join(root, SETTERS));
  const actual = [...new Set(baseline.map((entry) => entry.file))].flatMap((file) => {
    const text = source(`${WEB_SRC}${file}`);
    return text === undefined ? [] : scanSetters(file, text);
  });
  for (const entry of compareSetters(actual, baseline).stale) {
    problems.push(`${SETTERS} cez/raw-query-setter: ${entry.file} no longer has ${entry.site}; remove the entry`);
  }
  const contrastBaseline = readContrastBaseline(root);
  for (const entry of new Set(contrastBaseline)) {
    const separator = entry.indexOf(': ');
    const file = entry.slice(0, separator);
    const text = source(`${WEB_SRC}${file}`);
    const actual = text === undefined ? [] : scanContrast(text, paletteSurfaces()).map(site => `${file}: ${site}`);
    const expected = contrastBaseline.filter(site => site === entry).length;
    if (actual.filter(site => site === entry).length < expected) {
      problems.push(`${contrastBaselineFile} cez/card-2-contrast: stale entry ${entry}. Fix new sites; remove fixed entries from the baseline. Never add allowances. (hearsay-tools/cezarion#1133, hearsay-tools/cezarion#2423).`);
    }
  }
  return problems;
}

/** Each exception must still match its own access kind, not another helper in that file. */
export function staleHistoryReaders(root = repoRoot): string[] {
  return readHistoryReaders(join(root, historyReadersFile)).flatMap((entry) => {
    const path = join(root, entry.file);
    const sites = existsSync(path) ? historyAccesses(readFileSync(path, 'utf8')) : [];
    return sites.some((site) => site.kind === entry.kind) ? [] : [
      `${historyReadersFile} cez/run-history-reader: ${entry.file} no longer has ${entry.kind}; remove its exemption`,
    ];
  });
}

/** Every problem `npm run lint` reports, in one list. */
export async function lint(): Promise<string[]> {
  return lintProblems(true);
}

/** Repository checks outside oxlint, run by the pre-PR gate even with Squeal active. */
export async function lintWithoutOxlint(): Promise<string[]> {
  return lintProblems(false);
}

export function waitProblems(): string[] {
  return [...serverWaitProblems(), ...unitWaitProblems()];
}

/**
 * The checks oxlint cannot run, because each needs more than one file: stale baseline and reader-list entries, the
 * layer map, contract shims, stylesheets (oxlint reads no CSS) and test files outside
 * `packages/` (Squeal lints `packages/` only). Two checks also have a per-file part that oxlint runs as
 * `cez/kebab-filenames` and `cez/layer-import` (hearsay-tools/squawk#5077). When oxlint ran in the same command,
 * those parts are left out here, so each finding prints once. Without oxlint (`--repository-only`, the pre-PR gate),
 * they stay: Squeal lints only the changed files, and a layer-map edit changes no source file.
 */
export function repositoryProblems(oxlintRan = false): string[] {
  const perFile = !oxlintRan;
  return [...staleEntries(), ...layerMapProblems(repoRoot, perFile), ...staleProductEnvReads(), ...kebabFilenameProblems(repoRoot, oxlintRan), ...contractShimProblems(), ...guardianCssProblems(), ...externalTestHomeProblems(), ...scriptGhPrViewProblems(), ...gitPseudorefUpdateProblems()];
}

async function lintProblems(withOxlint: boolean): Promise<string[]> {
  // Start oxlint first: its child process works while the wait scans run here
  // (hearsay-tools/squawk#2545). The report keeps its order.
  const child = withOxlint ? oxlintProblems(repoRoot, LINT_PATHS) : Promise.resolve([]);
  // If a wait scan throws, its error is the one reported; a later child failure must not go unhandled.
  child.catch(() => {});
  const waits = waitProblems();
  const oxlint = await child;
  return [...waits, ...oxlint, ...repositoryProblems(withOxlint)];
}

/** Advisory repository notes (printed by `npm run lint`, never fail the exit code). */
export function repositoryAdvisories(root = repoRoot): string[] {
  return formatVanishedCopyAbsenceAdvisory(scanVanishedCopyAbsence(root));
}

if (import.meta.main) {
  const repositoryOnly = process.argv.includes('--repository-only');
  const problems = await (repositoryOnly ? lintWithoutOxlint() : lint()).catch((error: unknown) => [`lint failed: ${error instanceof Error ? error.message : String(error)}`]);
  for (const problem of problems) console.error(problem);
  try {
    for (const line of repositoryAdvisories()) console.log(line);
  } catch (error) {
    console.error(`note: vanished-copy-absence advisory skipped: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (problems.length > 0) {
    console.error(`\n${problems.length} lint problem(s). Rules: packages/cezar/src/lint/plugin.ts and packages/cezar/src/lint/run.ts`);
    process.exitCode = 1;
  } else {
    console.log(repositoryOnly ? 'lint: repository checks passed' : `lint: ${RULES.length} cez rules passed`);
  }
}
