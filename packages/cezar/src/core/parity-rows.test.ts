import '../runners/fixture/register-fixture-runner.testkit.ts';
import '../ci-wait/tools.testkit.ts';
import './every-runner.testkit.ts';
import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

import { formatRow, parityRowIndex, renderRows, runParityRows, unmatchedExemptions } from '../../scripts/parity-rows.ts';
import { BUILT_IN_RUNNER_IDS } from './built-in-runner-ids.testkit.ts';
import { harnessGroupRows } from './harness-parity-inventory.testkit.ts';
import { PARITY_ROSTER, PARITY_ROW_ID, SCENARIO_RUNNER } from './parity-classes.testkit.ts';
import { runnersWhere } from './runner-facts.ts';

const SRC = new URL('../', import.meta.url);

/** Every `id: '<row id>'` a kit file under `src` holds, as `[kit, id]`. */
function declaredRowIds(): [string, string][] {
  return readdirSync(SRC, { recursive: true, encoding: 'utf8' })
    .filter(file => file.endsWith('.testkit.ts'))
    .map(file => file.replaceAll('\\', '/'))
    .flatMap(kit => [...new Set([...readFileSync(new URL(kit, SRC), 'utf8').matchAll(/\bid: '([^']+)'/g)].map(match => match[1]!))]
      .filter(id => PARITY_ROW_ID.test(id)).map((id): [string, string] => [kit, id]));
}

describe('the parity row index (scripts/parity-rows.ts)', () => {
  const groups = harnessGroupRows();
  const index = parityRowIndex(groups);
  const rowOf = (id: string, kit?: string) => index.find(row => row.id === id && (kit === undefined || row.kit === kit))!;
  const lineAt = ({ file, line }: { file: string; line: number }) => readFileSync(new URL(`../../../${file}`, SRC), 'utf8').split('\n')[line - 1]!;
  const kits = new Set(index.map(row => row.kit));
  const ids = new Set(index.map(row => row.id));
  const pairs = new Set(index.map(row => `${row.kit} ${row.id}`));

  it('holds every row id a kit declares', () => {
    const declared = declaredRowIds();
    expect(declared.length).toBeGreaterThan(0);
    // A kit the index reads must give each of its own ids; any other kit may repeat an indexed
    // row for its cells, and must not declare a new one.
    const missing = declared.filter(([kit, id]) => kits.has(kit) ? !pairs.has(`${kit} ${id}`) : !ids.has(id));
    expect(missing.map(([kit, id]) => `${kit}: ${id}`)).toEqual([]);
  });

  it('gives each row id to one kit, except the ids two kits share today', () => {
    const shared = [...ids].filter(id => index.filter(row => row.id === id).length > 1);
    // Each is two different rows under one id. A new shared id fails here: take a free id.
    expect(shared.sort()).toEqual(['R17', 'R92']);
  });

  it('gives each row one scenario, except the id one list uses twice today', () => {
    // R85 is two rows under one id in CONTROL_CRITERIA: resume diagnostics and the CI rerun
    // (`parity-classes.test.ts` names the reuse). A new repeat fails here: take a free id.
    expect(index.filter(row => row.scenarios.length > 1).map(row => row.id)).toEqual(['R85']);
  });

  it('matches every exemption to a row', () => {
    expect(unmatchedExemptions(index)).toEqual([]);
  });

  it('prints a row with its names, scenario, kit and exemptions', () => {
    expect(formatRow({
      id: 'Z1', kit: 'core/example.testkit.ts', lists: ['A_CRITERIA', 'B_CRITERIA'], names: ['Z1 first name', 'second name'],
      scenarios: [], runners: ['claude', SCENARIO_RUNNER], declared: [{ file: 'a.testkit.ts', line: 3 }], cells: [{ file: 'a-cells.testkit.ts', line: 9 }], exemptions: [{ runner: 'pi', kind: 'capability-absent', reason: 'the wire has no such frame' }, { runner: 'omp', reason: 'no kind' }],
    })).toEqual([
      'Z1  first name',
      '    also: second name',
      '    scenario: (none declared)',
      '    kit: core/example.testkit.ts (A_CRITERIA, B_CRITERIA)',
      `    runners: claude, ${SCENARIO_RUNNER}`,
      '    declared: a.testkit.ts:3',
      '    cell: a-cells.testkit.ts:9',
      '    exempt: pi (capability-absent): the wire has no such frame',
      '    exempt: omp: no kind',
    ]);
    const bare = formatRow({ id: 'Z2', kit: 'k', lists: ['L'], names: [], scenarios: ['baseline'], runners: [], declared: [], cells: [], exemptions: [] });
    expect(bare[0]).toBe('Z2  (no name: its cells carry it in their titles)');
    expect(bare).toContain('    runners: (none: no cell registers it)');
  });

  it('answers a row query, a runner query and their errors', () => {
    const exempt = index.find(row => row.exemptions.length > 0)!;
    const { runner } = exempt.exemptions[0]!;

    const one = renderRows(index, { row: exempt.id });
    expect(one.error).toBeUndefined();
    expect(one.out[0]).toMatch(new RegExp(`^${exempt.id}  `));
    expect(one.out.at(-1)).toMatch(/^\d+ rows? in \d+ kits?$/);

    const byRunner = JSON.parse(renderRows(index, { runner, json: true }).out[0]!) as { id: string; exemptions: { runner: string }[] }[];
    expect(byRunner.map(row => row.id)).toContain(exempt.id);
    expect(byRunner.every(row => row.exemptions.length > 0 && row.exemptions.every(exemption => exemption.runner === runner))).toBe(true);

    expect(renderRows(index, { row: 'no-such-row' })).toEqual({ out: ['0 rows in 0 kits'], error: 'no kit declares row "no-such-row"' });
    // A declared row with no exemption for the runner is an empty answer, not an unknown row.
    const free = index.find(row => row.exemptions.every(exemption => exemption.runner !== runner))!;
    expect(renderRows(index, { row: free.id, runner })).toEqual({ out: ['0 rows in 0 kits'] });
    expect(renderRows(index, { runner: 'no-such-runner' }).error).toMatch(/^unknown runner "no-such-runner"; the runners are /);
  });

  it('gives an every-runner row the built-in roster and a shared row the scenario runner alone', () => {
    expect(rowOf('S36').runners).toEqual(BUILT_IN_RUNNER_IDS);
    expect(rowOf('U1').runners).toEqual(BUILT_IN_RUNNER_IDS);
    for (const id of ['U3w', 'A16']) expect(rowOf(id).runners, id).toEqual([SCENARIO_RUNNER]);
    // Rows whose family a `parityRunners` call or a family table names, not their criteria list.
    for (const id of ['R43', 'R47', 'R60', 'R72', 'R81', 'R97', 'R86']) expect(rowOf(id).runners, id).toEqual([SCENARIO_RUNNER]);
    expect(rowOf('R92', 'core/harness-parity-rows.testkit.ts').runners).toEqual([SCENARIO_RUNNER]);
    expect(rowOf('R92', 'core/harness-parity-core.testkit.ts').runners).toEqual(BUILT_IN_RUNNER_IDS);
  });

  it('gives each of two rows under one id its own cells', () => {
    const files = (kit: string) => rowOf('R92', kit).cells.map(cell => cell.file.slice(cell.file.lastIndexOf('/') + 1));
    expect(files('core/harness-parity-rows.testkit.ts')).toEqual(['ci-wait-retry-parity.test.ts']);
    expect(files('core/harness-parity-core.testkit.ts')).toEqual(['skill-provision-rows.testkit.ts']);
  });

  it('leaves exempt runners out, joins the families of one row and adds the fixture seam rows', () => {
    expect(rowOf('U30').runners).toEqual(runnersWhere(facts => facts.nativeSubagents === 'reported'));
    expect(rowOf('R44').runners).toEqual(runnersWhere(facts => facts.transport === 'http'));
    expect(rowOf('R44').runners).toContain('opencode');
    // R85 is shared in the CI rerun family and every-runner in resume diagnostics.
    expect(rowOf('R85').runners).toEqual(PARITY_ROSTER);
    expect(rowOf('S1').runners).toEqual(PARITY_ROSTER);
    // Its cells are in their own test files, outside every family.
    for (const id of ['I3', 'R24', 'R61', 'WP1']) expect(rowOf(id).runners, id).toEqual(BUILT_IN_RUNNER_IDS);
    // No bundled runner reports history at start (S21); a bare row id that no file spells has no cell to run (R27).
    expect(index.filter(row => row.runners.length === 0).map(row => row.id)).toEqual(['S21', 'R27']);
  });

  it('locates each row declaration and its cells', () => {
    for (const row of index) {
      expect(row.declared.length, row.id).toBeGreaterThan(0);
      for (const location of row.declared) expect(lineAt(location), row.id).toContain(`id: '${row.id}'`);
    }
    expect(rowOf('U3w').cells.map(cell => cell.file)).toEqual(['packages/cezar/src/workflows/waits-parity-mixed-cells.testkit.ts']);
    expect(lineAt(rowOf('U3w').cells[0]!)).toContain('it(`${runner} U3w ');
    expect(lineAt(rowOf('R44').cells[0]!)).toContain('R44: backend =>');
    // A computed title is found through the range its kit registers.
    expect(lineAt(rowOf('R63').cells[0]!)).toContain('Registered as R61–R66');
  });

  it('locates a cell for every row that one registers, computed titles included', () => {
    // A new way to register a computed title fails here, until the script reads it.
    expect(index.filter(row => row.cells.length === 0).map(row => row.id)).toEqual(['R27']);
    // Each is a `Registered as` comment, a line that writes the row id, or one that uses its list.
    const unexplained = index.flatMap(row => row.cells.map(lineAt)
      .filter(line => !line.includes('Registered as') && !new RegExp(`\\b${row.id}\\b`).test(line) && !row.lists.some(list => line.includes(list)))
      .map(line => `${row.id}: ${line.trim()}`));
    expect(unexplained).toEqual([]);
    // A computed title is marked where it registers, not where its id is chosen.
    for (const [id, marker, title] of [
      ['R72', 'R72, R73', '${cell} preserves a failed CI attempt'], ['R82', 'R81–R83', '${cell} delivers one committed conflict'],
      ['R98', 'R97–R99', '${cell} delivers one committed merge'], ['U29p', 'U29p, U29q', '${row} three empty'],
    ] as const) {
      const [cell, ...others] = rowOf(id).cells;
      expect(others, id).toEqual([]);
      expect(lineAt(cell!), id).toContain(`Registered as ${marker}.`);
      expect(lineAt({ file: cell!.file, line: cell!.line + 1 }), id).toContain(title);
    }
    // R75 writes its own title: a marker elsewhere must not take its place.
    expect(rowOf('R75').cells.map(lineAt)).toEqual([expect.stringContaining('it(`${runner} R75 ')]);
    const listed = (id: string) => rowOf(id).cells.map(lineAt).join('\n');
    expect(listed('I4')).toContain('= ANSWER_DELIVERY_CRITERIA;');
    expect(listed('T1')).toContain('of WORKFLOW_TIMEOUT_CRITERIA)');
  });

  it('prints runners and locations in text and in --json', () => {
    const [cell] = rowOf('U3w').cells;
    expect(runParityRows(['--row', 'U3w'], groups).out).toEqual(expect.arrayContaining([
      `    runners: ${SCENARIO_RUNNER}`, `    cell: ${cell!.file}:${cell!.line}`,
    ]));
    const [json] = JSON.parse(runParityRows(['--row', 'U3w', '--json'], groups).out[0]!) as typeof index;
    expect(json).toMatchObject({ runners: [SCENARIO_RUNNER], cells: [cell], declared: rowOf('U3w').declared });
  });

  it('runs as a command under plain node', { timeout: 60_000 }, () => {
    const script = fileURLToPath(new URL('../../scripts/parity-rows.ts', import.meta.url));
    const out = execFileSync(process.execPath, [script, '--row', 'R1', '--json'], { encoding: 'utf8' });
    expect((JSON.parse(out) as typeof index)[0]!.runners).toEqual(BUILT_IN_RUNNER_IDS);
  });

  it('reads its arguments and reports a refused flag with the usage line', () => {
    const exempt = index.find(row => row.exemptions.length > 0)!;
    expect(runParityRows(['--row', exempt.id], groups)).toEqual(renderRows(index, { row: exempt.id }));
    for (const args of [['--row'], ['--no-such-flag'], ['stray']]) {
      const { out, error } = runParityRows(args, groups);
      expect(out).toEqual([]);
      expect(error).toMatch(/\nusage: node packages\/cezar\/scripts\/parity-rows\.ts /);
    }
  });
});
