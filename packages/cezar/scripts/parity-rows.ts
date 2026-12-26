import { BUILT_IN_RUNNER_IDS } from '../src/core/built-in-runner-ids.testkit.ts';
/**
 * Prints the parity row index: every row the parity kits declare, the runners that run it, the
 * source lines that declare and register it, and the runners exempt from it.
 *
 *   node packages/cezar/scripts/parity-rows.ts [--row <id>] [--runner <id>] [--json]
 *
 * `--row` prints one row id; `--runner` prints the rows that runner is exempt from.
 *
 * The index is read from the lists the kits export. This file names the kit modules and holds no
 * row and no exemption. `src/core/parity-rows.test.ts` fails when a kit declares a row id that is
 * missing here.
 *
 * A row's runners come from the parity families that register it (`parity-classes.testkit.ts`):
 * the family of its criteria list, the harness groups that register it, or the family a
 * `parityRunners` call names for it. A row no family registers has its cells in a test file of its
 * own, which runs every built-in runner. A runner a row exempts is not in its runners.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';

import * as harnessCore from '../src/core/harness-parity-core.testkit.ts';
import * as parityExemptions from '../src/core/parity-exemptions.testkit.ts';
import * as harnessRows from '../src/core/harness-parity-rows.testkit.ts';
import {
  PARITY_FAMILIES, PARITY_ROSTER, PARITY_ROW_ID, parityRowId, parityRunners, SCENARIO_RUNNER, type ParityFamilyName,
} from '../src/core/parity-classes.testkit.ts';
import * as seamContract from '../src/core/seam-contract.testkit.ts';
import * as monitoringTurn from '../src/workflows/monitoring-turn.testkit.ts';
import * as waits from '../src/workflows/waits-parity.testkit.ts';
import * as uiRows from '../src/core/ui-parity-rows.testkit.ts';
import * as subagents from '../src/workflows/waits-subagents-rows.testkit.ts';
import * as subagentExemptions from '../src/workflows/waits-subagents-exemptions.testkit.ts';
import { CI_FAILURE_GROUPS, ciFailureRowId } from '../src/workflows/ci-wait-failure-rows.testkit.ts';
import { collectResumeDiagnosticsTitles } from '../src/workflows/resume-diagnostics-rows.testkit.ts';

/** The kit modules that declare rows, by path under `packages/cezar/src`. */
const KITS: Readonly<Record<string, object>> = {
  'core/ui-parity-rows.testkit.ts': uiRows,
  'core/harness-parity-core.testkit.ts': harnessCore,
  'core/parity-exemptions.testkit.ts': parityExemptions,
  'core/harness-parity-rows.testkit.ts': harnessRows,
  'core/seam-contract.testkit.ts': seamContract,
  'workflows/monitoring-turn.testkit.ts': monitoringTurn,
  'workflows/waits-parity.testkit.ts': waits,
  'workflows/waits-subagents-rows.testkit.ts': subagents,
  'workflows/waits-subagents-exemptions.testkit.ts': subagentExemptions,
};

/** The criteria lists whose every row belongs to one family, by export name. */
const LIST_FAMILIES: Readonly<Record<string, ParityFamilyName>> = {
  UI_CRITERIA: 'ui-parity',
  WAIT_CRITERIA: 'waits',
  SUBAGENT_CRITERIA: 'waits-subagents',
  MONITORING_TURN_CRITERIA: 'monitoring-turn',
  MONITORING_ORDER_CRITERIA: 'monitoring-turn',
  MONITORING_ACK_CRITERIA: 'monitoring-turn',
  AUTONOMOUS_CRITERIA: 'workflow-autonomous',
  WORKFLOW_ASK_CRITERIA: 'workflow-ask',
  FINAL_MESSAGE_CRITERIA: 'workflow-final-message',
  FOLLOWUP_CRITERIA: 'workflow-followup',
  NO_PROGRESS_CRITERIA: 'workflow-no-progress',
  STEP_COMPLETION_CRITERIA: 'workflow-step-completion',
  WORKFLOW_TIMEOUT_CRITERIA: 'workflow-timeout',
  SKILL_RESUME_CRITERIA: 'skill-resume',
  SKILL_PROVISION_CRITERIA: 'skill-provision',
  WORKTREE_SETUP_CRITERIA: 'worktree-setup',
  SKILL_LIST_CRITERIA: 'runner-skills',
  SHUTDOWN_CRITERIA: 'runner-shutdown',
  MODEL_REFUSAL_CRITERIA: 'model-refusal',
};

/** The lists the harness groups register rows from, apart from their other families. */
const HARNESS_LISTS: readonly string[] = ['SEAM_ROWS', 'SEAM_CONTRACT_ROWS', 'RUN_ROWS', 'INPUT_ROWS', 'FOLLOW_ON_ROWS', 'CONTROL_CRITERIA', 'PERMISSION_CRITERIA'];

const SRC = new URL('../src/', import.meta.url);
const SRC_PATH = 'packages/cezar/src/';

export interface SourceLocation {
  /** From the repository root. */
  readonly file: string;
  readonly line: number;
}

export interface IndexedExemption {
  readonly runner: string;
  /** Absent where the kit's exemption list declares no kind. */
  readonly kind?: string;
  readonly reason: string;
}

/** One row id of one kit. Two kits that declare the same id give two rows. */
export interface IndexedRow {
  readonly id: string;
  readonly kit: string;
  /** The exported lists that declare it. */
  readonly lists: readonly string[];
  /** More than one where a list declares the id once for each variant. */
  readonly names: readonly string[];
  readonly scenarios: readonly string[];
  /** The runners that run the row live, `fixture` being the scenario runner. Empty when no cell registers it. */
  readonly runners: readonly string[];
  /** The kit lines that declare the row. */
  readonly declared: readonly SourceLocation[];
  /** The lines that register its cells: its `Registered as` comments and the ones that write its
   *  title or body by row id, else the ones that turn its criteria list into cells. Empty when no
   *  file registers it. Two kits' rows with one id can show the same lines. */
  readonly cells: readonly SourceLocation[];
  /** Exemption lists name a row by id only, so two kits' rows with one id show the same ones. */
  readonly exemptions: readonly IndexedExemption[];
}

type Entry = Readonly<Record<string, unknown>>;
const isEntry = (value: unknown): value is Entry => typeof value === 'object' && value !== null;
const text = (value: unknown): string | undefined => typeof value === 'string' ? value : undefined;

/** Every exported list of a kit whose entries all pass `match`. */
function exportedLists(kit: object, match: (entry: Entry) => boolean): [string, readonly Entry[]][] {
  return Object.entries(kit).filter((pair): pair is [string, Entry[]] => {
    const list: unknown = pair[1];
    return Array.isArray(list) && list.length > 0 && list.every(entry => isEntry(entry) && match(entry));
  });
}

const isRow = (entry: Entry) => PARITY_ROW_ID.test(text(entry.id) ?? '');
const isExemption = (entry: Entry) => text(entry.criterion) !== undefined && text(entry.reason) !== undefined
  && text(entry.backend ?? entry.runner) !== undefined;

interface Source { readonly file: string; readonly lines: readonly string[] }

/** Every test and testkit file under `src`, but for the ones that only talk about rows. */
function testSources(): Source[] {
  return readdirSync(SRC, { recursive: true, encoding: 'utf8' })
    .map(file => file.replaceAll('\\', '/'))
    .filter(file => /\.(?:test|testkit)\.ts$/.test(file) && !/(?:^|\/)parity-(?:classes|rows)\./.test(file))
    .sort()
    .map(file => ({ file, lines: readFileSync(new URL(file, SRC), 'utf8').split('\n') }));
}

const PARITY_SOURCE = /(?:parity|harness|rows|cells|diagnostics)[\w.-]*\.(?:test|testkit)\.ts$/;

const at = (file: string, index: number): SourceLocation => ({ file: `${SRC_PATH}${file}`, line: index + 1 });

/** Each row id a `parityRunners('<family>', … '<row>' …)` call of one file names, with that family. */
function familyCalls(lines: readonly string[]): [string, ParityFamilyName][] {
  return lines.flatMap(line => [...line.matchAll(/parityRunners\('([\w:-]+)',([^)]*)\)/g)]
    .filter(call => call[1]! in PARITY_FAMILIES)
    .flatMap(call => [...call[2]!.matchAll(/'([A-Z]{1,2}\d+[a-z]*)'/g)].map((row): [string, ParityFamilyName] => [row[1]!, call[1] as ParityFamilyName])));
}

/** The families a row of a harness list joins by name: `parityRunners` calls, and the two
 *  families whose rows their own tables compute. */
function namedFamilies(sources: readonly Source[]): Map<string, Set<ParityFamilyName>> {
  const families = new Map<string, Set<ParityFamilyName>>();
  const add = (id: string, family: ParityFamilyName) => families.set(id, (families.get(id) ?? new Set()).add(family));
  for (const { lines } of sources) for (const [id, family] of familyCalls(lines)) add(id, family);
  for (const row of Object.values(CI_FAILURE_GROUPS).flat()) add(ciFailureRowId(row), 'ci-wait-failure');
  for (const title of collectResumeDiagnosticsTitles()) add(parityRowId(title)!, 'resume-diagnostics');
  return families;
}

/** The seam rows the fixture runner registers beside their family (`runners/fixture/fixture-runner.test.ts`). */
function fixtureSeamRows(sources: readonly Source[]): Set<string> {
  const source = sources.find(({ file }) => file === 'runners/fixture/fixture-runner.test.ts')!.lines.join('\n');
  const list = /const FIXTURE_SEAM_ROWS = \[([^\]]*)\]/.exec(source)![1]!;
  return new Set([...list.matchAll(/'([^']+)'/g)].map(match => match[1]!));
}

const ROW = '[A-Z]{1,2}\\d+[a-z]*';
/** A cell's title: a string that starts with the row id, after the runner where it names one. */
const TITLE = new RegExp(`(?<!Error\\()[\`'"](?:(?:\\$\\{[^}]+\\}|%s) )?(${ROW}) (?=[\\w($])`, 'g');
/** A cell body keyed by the row id, a `cell('<row>'` call, or a branch for one row's cell. */
const BODY = new RegExp(`^\\s*(${ROW}): (?:\\(|async\\b|\\{|\\w+ =>|\\w+Cell\\b)|\\bcell\\('(${ROW})'|\\bid === '(${ROW})'`, 'g');
/** The comment above or on a line that registers computed titles, which no text search can read:
 *  `Registered as R61–R66`, `Registered as U28w, U28r, U28p`, `Registered as R24/R25`. */
const REGISTERED = /Registered as ([A-Z]+\d+[a-z]*(?:(?:–|\/|, )[A-Z]+\d+[a-z]*)*)/g;

/** The row ids a `Registered as` list names, with its ranges written out. */
function registeredIds(list: string): string[] {
  return list.split(/, |\//).flatMap(part => {
    const range = /^([A-Z]+)(\d+)–[A-Z]+(\d+)$/.exec(part);
    if (!range) return [part];
    const [, prefix, from, to] = range;
    return Array.from({ length: Number(to) - Number(from) + 1 }, (_, index) => `${prefix}${Number(from) + index}`);
  });
}
/** A line that only types a cell body: `R85: (runner: string) => () => Promise<void>;`. */
const CELL_TYPE = /=> \(\) => Promise<void>;$/;
const COMMENT = /^\s*(?:\/\/|\/?\*)/;

/** Guards name rows and mocks declare exemptions from them: neither registers a cell. */
const NO_CELLS = /(?:registration[\w.-]*\.test|inventory\.testkit|mock(?:\.testkit)?)\.ts$|(?:^|\/)harness-parity-cells\./;

type Locations = Map<string, SourceLocation[]>;
const addAt = (map: Locations, key: string, location: SourceLocation) => map.set(key, [...(map.get(key) ?? []), location]);

/** The `Registered as` lines and the lines that write a row's title or body, from one pass. */
function cellLocations(sources: readonly Source[]): { marked: Locations; written: Locations } {
  const marked: Locations = new Map();
  const written: Locations = new Map();
  for (const { file, lines } of sources) {
    lines.forEach((line, index) => {
      for (const [, list] of line.matchAll(REGISTERED)) for (const id of registeredIds(list!)) addAt(marked, id, at(file, index));
      if (NO_CELLS.test(file) || COMMENT.test(line) || CELL_TYPE.test(line)) return;
      const ids = new Set([...line.matchAll(TITLE), ...line.matchAll(BODY)].map(match => (match[1] ?? match[2] ?? match[3])!));
      for (const id of ids) if (!line.includes(`id: '${id}'`)) addAt(written, id, at(file, index));
    });
  }
  return { marked, written };
}

/** The lines that turn a criteria list into cells: a loop over it, or a pick from it by position. */
function listUses(sources: readonly Source[], list: string): SourceLocation[] {
  const use = new RegExp(`(?:\\bof|=|\\.\\.\\.)\\s*${list}(?:\\b(?!\\.(?:map|find|every|some)))|\\b${list}(?:\\.filter\\(|\\[\\d)`);
  const uses = sources.filter(({ file }) => !NO_CELLS.test(file)).flatMap(({ file, lines }) =>
    lines.flatMap((line, index) => !COMMENT.test(line) && !line.includes('expect(') && use.test(line) ? [at(file, index)] : []));
  const testkits = uses.filter(use => use.file.endsWith('.testkit.ts'));
  return testkits.length > 0 ? testkits : uses;
}

/** The parity files' lines where any are among them: another test can number its own cases alike. */
function preferParity(locations: readonly SourceLocation[]): readonly SourceLocation[] {
  const parity = locations.filter(location => PARITY_SOURCE.test(location.file));
  return parity.length > 0 ? parity : locations;
}

/** Two rows under one id: the files that name one of this row's families for the id hold its
 *  cells; with none, the files that name no other family do. */
function cellsOfFamilies(cells: readonly SourceLocation[], id: string, families: ReadonlySet<ParityFamilyName>, sources: readonly Source[]): readonly SourceLocation[] {
  const calls = new Map(sources.map(({ file, lines }) => [`${SRC_PATH}${file}`, familyCalls(lines).filter(([row]) => row === id)]));
  const named = cells.filter(cell => calls.get(cell.file)!.some(([, family]) => families.has(family)));
  return named.length > 0 ? named : cells.filter(cell => calls.get(cell.file)!.length === 0);
}

/** `harnessGroups` is the row ids each harness group registers (`harness-parity-inventory.testkit.ts`). */
export function parityRowIndex(harnessGroups: ReadonlyMap<string, ReadonlySet<string>>): IndexedRow[] {
  const sources = testSources();
  const named = namedFamilies(sources);
  const onFixture = fixtureSeamRows(sources);
  const { marked, written } = cellLocations(sources);
  const exemptions = new Map<string, IndexedExemption[]>();
  for (const kit of Object.values(KITS)) {
    for (const [, list] of exportedLists(kit, isExemption)) {
      for (const entry of list) {
        const kind = text(entry.kind);
        const exemption = { runner: text(entry.backend ?? entry.runner)!, ...(kind === undefined ? {} : { kind }), reason: text(entry.reason)! };
        exemptions.set(text(entry.criterion)!, [...(exemptions.get(text(entry.criterion)!) ?? []), exemption]);
      }
    }
  }
  const rows = new Map<string, { id: string; kit: string; lists: Set<string>; names: Set<string>; scenarios: Set<string> }>();
  for (const [kit, module] of Object.entries(KITS)) {
    for (const [list, entries] of exportedLists(module, isRow)) {
      for (const entry of entries) {
        const id = text(entry.id)!;
        const row = rows.get(`${kit} ${id}`) ?? { id, kit, lists: new Set(), names: new Set(), scenarios: new Set() };
        rows.set(`${kit} ${id}`, row);
        row.lists.add(list);
        if (text(entry.name) !== undefined) row.names.add(text(entry.name)!);
        if (text(entry.scenario) !== undefined) row.scenarios.add(text(entry.scenario)!);
      }
    }
  }
  // Each kit's own file and the files that import it.
  const ofKit = new Map(Object.keys(KITS).map(kit => {
    const imported = `/${kit.slice(kit.lastIndexOf('/') + 1)}'`;
    return [kit, new Set(sources.filter(({ file, lines }) => file === kit || lines.some(line => line.includes(imported))).map(({ file }) => `${SRC_PATH}${file}`))];
  }));
  const listNames = new Set([...rows.values()].flatMap(row => [...row.lists]));
  const uses = new Map([...listNames].map(list => [list, listUses(sources, list)]));
  return [...rows.values()].map(row => {
    const lists = [...row.lists];
    const families = new Set<ParityFamilyName>(lists.flatMap(list => LIST_FAMILIES[list] ?? []));
    if (lists.some(list => HARNESS_LISTS.includes(list))) {
      for (const [group, ids] of harnessGroups) if (ids.has(row.id)) families.add(`harness:${group}` as ParityFamilyName);
      for (const family of named.get(row.id) ?? []) if (lists.includes('CONTROL_CRITERIA')) families.add(family);
    }
    const kit = sources.find(source => source.file === row.kit)!;
    const declared = kit.lines.flatMap((line, index) => line.includes(`id: '${row.id}'`) ? [at(row.kit, index)] : []);
    // A file that imports the row's kit numbers its cells by that kit; another can reuse the id.
    const own = (written.get(row.id) ?? []).filter(cell => ofKit.get(row.kit)!.has(cell.file));
    const found = [[...marked.get(row.id) ?? [], ...own], lists.flatMap(list => uses.get(list)!), written.get(row.id) ?? []]
      .map(preferParity).find(locations => locations.length > 0) ?? [];
    const shared = [...rows.values()].filter(other => other.id === row.id).length > 1;
    const cells = [...shared ? cellsOfFamilies(found, row.id, families, sources) : found];
    // No family: the row's cells are in their own test file, on every built-in runner. A
    // `CONTROL_CRITERIA` entry is a bare id, so it has no cell until a file spells it.
    const registered = new Set(families.size > 0 ? [...families].flatMap(family => parityRunners(family, row.id))
      : cells.length > 0 || !lists.includes('CONTROL_CRITERIA') ? BUILT_IN_RUNNER_IDS : []);
    if (lists.includes('SEAM_ROWS') && onFixture.has(row.id)) registered.add(SCENARIO_RUNNER);
    const rowExemptions = exemptions.get(row.id) ?? [];
    return {
      id: row.id, kit: row.kit, lists, names: [...row.names], scenarios: [...row.scenarios],
      runners: PARITY_ROSTER.filter(runner => registered.has(runner) && !rowExemptions.some(exemption => exemption.runner === runner)),
      declared, cells, exemptions: rowExemptions,
    };
  });
}

/** The exemption ids that name no indexed row. */
export function unmatchedExemptions(index: readonly IndexedRow[]): string[] {
  const ids = new Set(index.map(row => row.id));
  return Object.values(KITS).flatMap(kit => exportedLists(kit, isExemption))
    .flatMap(([, list]) => list.map(entry => text(entry.criterion)!)).filter(id => !ids.has(id));
}

/** The lines that print one row. */
export function formatRow(row: IndexedRow): string[] {
  // Some kits start a name with the row id; the id is already the first column.
  const names = row.names.map(name => name.startsWith(`${row.id} `) ? name.slice(row.id.length + 1) : name);
  return [
    `${row.id}  ${names[0] ?? '(no name: its cells carry it in their titles)'}`,
    ...names.slice(1).map(name => `    also: ${name}`),
    `    scenario: ${row.scenarios.join(', ') || '(none declared)'}`,
    `    kit: ${row.kit} (${row.lists.join(', ')})`,
    `    runners: ${row.runners.join(', ') || '(none: no cell registers it)'}`,
    ...row.declared.map(({ file, line }) => `    declared: ${file}:${line}`),
    ...row.cells.map(({ file, line }) => `    cell: ${file}:${line}`),
    ...row.exemptions.map(({ runner, kind, reason }) => `    exempt: ${runner}${kind === undefined ? '' : ` (${kind})`}: ${reason}`),
  ];
}

const count = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;

export interface RowQuery { readonly row?: string; readonly runner?: string; readonly json?: boolean }

/** What the command prints for a query: `out` on stdout, `error` on stderr with exit code 1. */
export function renderRows(index: readonly IndexedRow[], query: RowQuery): { out: string[]; error?: string } {
  if (query.runner !== undefined && !(BUILT_IN_RUNNER_IDS as readonly string[]).includes(query.runner)) {
    return { out: [], error: `unknown runner "${query.runner}"; the runners are ${BUILT_IN_RUNNER_IDS.join(', ')}` };
  }
  const named = index.filter(row => query.row === undefined || row.id === query.row);
  const rows = named
    .map(row => query.runner === undefined ? row : { ...row, exemptions: row.exemptions.filter(exemption => exemption.runner === query.runner) })
    .filter(row => query.runner === undefined || row.exemptions.length > 0);
  const out = query.json
    ? [JSON.stringify(rows, null, 2)]
    : [...rows.flatMap(formatRow), `${count(rows.length, 'row')} in ${count(new Set(rows.map(row => row.kit)).size, 'kit')}`];
  return named.length === 0 && query.row !== undefined ? { out, error: `no kit declares row "${query.row}"` } : { out };
}

const USAGE = 'usage: node packages/cezar/scripts/parity-rows.ts [--row <id>] [--runner <id>] [--json]';

/** What the command prints for its arguments. A flag `parseArgs` refuses is an error with the usage line. */
export function runParityRows(args: readonly string[], harnessGroups: ReadonlyMap<string, ReadonlySet<string>>): { out: string[]; error?: string } {
  let query: RowQuery;
  try {
    query = parseArgs({ args: [...args], options: { row: { type: 'string' }, runner: { type: 'string' }, json: { type: 'boolean' } } }).values;
  } catch (error) {
    return { out: [], error: `${(error as Error).message}\n${USAGE}` };
  }
  return renderRows(parityRowIndex(harnessGroups), query);
}

/** The harness groups' real registrations. Their kits use syntax Node does not strip, so `tsx` loads them. */
async function loadHarnessGroups(): Promise<ReadonlyMap<string, ReadonlySet<string>>> {
  const { register } = await import('tsx/esm/api');
  register();
  const { registerBundledRunners } = await import('../src/core/bundled-runners.testkit.ts');
  const { sealTestRunners } = await import('../src/core/runner-registry.testkit.ts');
  const { fixtureRunner } = await import('../src/runners/fixture/definition.testkit.ts');
  await registerBundledRunners();
  sealTestRunners(fixtureRunner);
  return (await import('../src/core/harness-parity-inventory.testkit.ts')).harnessGroupRows();
}

async function main(): Promise<void> {
  const { out, error } = runParityRows(process.argv.slice(2), await loadHarnessGroups());
  for (const line of out) console.log(line);
  if (error !== undefined) {
    console.error(error);
    process.exitCode = 1;
  }
}

if (import.meta.main) await main();
