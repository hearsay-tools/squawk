import '../runners/fixture/register-fixture-runner.testkit.ts';
import '../ci-wait/tools.testkit.ts';
import './every-runner.testkit.ts';
import { BUILT_IN_RUNNER_IDS } from './built-in-runner-ids.testkit.ts';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { HARNESS_PARITY_GROUPS, harnessGroupRows, parityRowScenarios } from './harness-parity-inventory.testkit.ts';
import { CI_FAILURE_GROUPS, ciFailureRowId } from '../workflows/ci-wait-failure-rows.testkit.ts';
import { collectResumeDiagnosticsTitles } from '../workflows/resume-diagnostics-rows.testkit.ts';
import {
  AUTONOMOUS_CRITERIA, FINAL_MESSAGE_CRITERIA, FOLLOWUP_CRITERIA, MODEL_REFUSAL_CRITERIA, NO_PROGRESS_CRITERIA, SHUTDOWN_CRITERIA,
  SKILL_PROVISION_CRITERIA, SKILL_RESUME_CRITERIA, STEP_COMPLETION_CRITERIA, WORKFLOW_ASK_CRITERIA, WORKFLOW_TIMEOUT_CRITERIA,
  WORKTREE_SETUP_CRITERIA, SKILL_LIST_CRITERIA, HARNESS_ADAPTERS, type ScenarioName,
} from './harness-parity-core.testkit.ts';
import { WAIT_CRITERIA } from '../workflows/waits-parity.testkit.ts';
import { MONITORING_ACK_CRITERIA, MONITORING_ORDER_CRITERIA, MONITORING_TURN_CRITERIA } from '../workflows/monitoring-turn.testkit.ts';
import {
  EXEMPT_ROWS, FACT_VALUE_TESTS, NO_SESSION_RUNNER, PARITY_FAMILIES, PARITY_FILES, SCENARIO_RUNNER, SHARED_RUNNERS, parityRowId, parityRunners, runsOn, turnPathValues,
  type ParityFamilyName, type TurnPathFact,
  SCENARIO_CLASSES,
} from './parity-classes.testkit.ts';
import { PARITY_EXEMPTIONS } from './parity-exemptions.testkit.ts';
import { RUNNER_FACTS, type RunnerFacts } from './runner-facts.ts';
import { COMBINATION_ROWS, type CombinationException } from '../lint/runner-fact-combination.ts';

const src = join(import.meta.dirname, '..');
const FACTS_WITH_SCENARIO: Readonly<Record<string, RunnerFacts>> = RUNNER_FACTS;

describe('the scenario runner and the fact-value unit tests (docs/adr/0063-one-scenario-runner.md)', () => {
  it('runs shared and no-session rows on the scenario runner alone', () => {
    expect(SCENARIO_RUNNER).toBe('fixture');
    expect(BUILT_IN_RUNNER_IDS).not.toContain(SCENARIO_RUNNER);
    expect(SHARED_RUNNERS).toEqual([SCENARIO_RUNNER]);
    expect(NO_SESSION_RUNNER).toBe(SCENARIO_RUNNER);
  });

  // Guard 1: every declared value the scenario runner does not show names unit tests that spell it.
  it('names unit tests for every turn-path fact value the scenario runner does not declare', () => {
    expect(factValueProblems(FACT_VALUE_TESTS, FACTS_WITH_SCENARIO)).toEqual([]);
  });

  it('fails a missing value, a stale value, the scenario runner\'s own value and a bad file', () => {
    const tests = { ...FACT_VALUE_TESTS, 'inputDelivery.acknowledgement': {} };
    expect(factValueProblems(tests, FACTS_WITH_SCENARIO)).toEqual(['inputDelivery.acknowledgement response: no unit test is named']);
    // Without the runners that declare them, neither always-held nor unknown-skill error is declared.
    const withoutDeclarers = Object.fromEntries(Object.entries(FACTS_WITH_SCENARIO).filter(([, facts]) =>
      facts.inputDelivery.humanInputAtTurnEnd !== 'always-held' && facts.skillUnknownName !== 'error'));
    expect(factValueProblems(FACT_VALUE_TESTS, withoutDeclarers)).toEqual([
      'inputDelivery.humanInputAtTurnEnd always-held: no runner declares it',
      'skillUnknownName error: no runner declares it',
    ]);
    const stale = { ...FACT_VALUE_TESTS, 'inputDelivery.consumption': { ...FACT_VALUE_TESTS['inputDelivery.consumption'], gone: ['workflows/turn-path-fact-values.test.ts'] } };
    expect(factValueProblems(stale, FACTS_WITH_SCENARIO)).toEqual(['inputDelivery.consumption gone: no runner declares it']);
    const own = { ...FACT_VALUE_TESTS, systemPromptOnResume: { ...FACT_VALUE_TESTS.systemPromptOnResume, resent: ['workflows/launch-system-prompt.test.ts'] } };
    expect(factValueProblems(own, FACTS_WITH_SCENARIO)).toEqual([`systemPromptOnResume resent: the scenario runner ${SCENARIO_RUNNER} declares it, so its parity rows test it`]);
    const files = { ...FACT_VALUE_TESTS, 'inputDelivery.humanInputAtTurnEnd': { ...FACT_VALUE_TESTS['inputDelivery.humanInputAtTurnEnd'], 'never-held': ['workflows/nowhere.test.ts', 'workflows/waits-parity.test.ts', 'workflows/launch-system-prompt.test.ts'] } };
    expect(factValueProblems(files, FACTS_WITH_SCENARIO)).toEqual([
      'inputDelivery.humanInputAtTurnEnd never-held: workflows/nowhere.test.ts does not exist',
      'inputDelivery.humanInputAtTurnEnd never-held: workflows/waits-parity.test.ts is a parity file',
      'inputDelivery.humanInputAtTurnEnd never-held: workflows/launch-system-prompt.test.ts does not spell \'never-held\'',
    ]);
  });
});

describe('the parity classification table (hearsay-tools/cezarion#2991)', () => {
  const parityFiles = ['core', 'workflows', 'server', 'runners'].flatMap(dir => readdirSync(join(src, dir), { recursive: dir === 'runners', encoding: 'utf8' })
    // A parity test file: `<family>-parity.test.ts`, a server `contract-parity.<area>.test.ts`, the harness closure
    // guard and the monitoring-turn files. A testkit's own unit test is not one.
    .filter(file => /-parity(?:\.[a-z]+|-closure)?\.test\.ts$/.test(file) && !file.endsWith('.testkit.test.ts')
      || (dir === 'workflows' && /^monitoring-turn-.*\.test\.ts$/.test(file)))
    .map(file => `${dir}/${file}`));

  // Guard 3: each family has one class (one table entry), and every parity test file belongs to one.
  it('places every parity test file in exactly one file pattern, and every family has a file', () => {
    expect(parityFiles.length).toBeGreaterThan(100);
    const unplaced = parityFiles.filter(file => PARITY_FILES.filter(([pattern]) => pattern.test(file)).length !== 1);
    expect(unplaced).toEqual([]);
    const placed = new Set(PARITY_FILES.filter(([pattern]) => parityFiles.some(file => pattern.test(file))).flatMap(([, families]) => families));
    expect(Object.keys(PARITY_FAMILIES).filter(family => !placed.has(family as ParityFamilyName))).toEqual([]);
  });

  it('names one family for each harness group', () => {
    const groups = Object.values(HARNESS_PARITY_GROUPS).flat();
    expect(Object.keys(PARITY_FAMILIES).filter(family => family.startsWith('harness:')).sort()).toEqual(groups.map(group => `harness:${group}`).sort());
  });

  it('lists every-runner rows only in shared families, each with a reason', () => {
    for (const [family, entry] of Object.entries(PARITY_FAMILIES) as Array<[string, { class: string; everyRunner?: Record<string, string> }]>) {
      if (entry.class !== 'shared') expect(entry.everyRunner, family).toBeUndefined();
      for (const [row, why] of Object.entries(entry.everyRunner ?? {})) {
        expect(parityRowId(`runner ${row} …`), `${family} ${row}`).toBe(row);
        expect(why.length, `${family} ${row}`).toBeGreaterThan(10);
      }
    }
  });

  it('runs the per-runner smoke rows R1 and U1 on every runner', () => {
    expect(parityRunners('harness:run', 'R1')).toEqual(BUILT_IN_RUNNER_IDS);
    expect(parityRunners('waits', 'U1')).toEqual(BUILT_IN_RUNNER_IDS);
  });

  it('runs a row any runner is exempt from, and a cell with no row id, on every runner', () => {
    // The skill list family runs on every runner whatever this set holds, so a runner that exempts its row adds no entry.
    const skillList = new Set<string>(SKILL_LIST_CRITERIA.map(({ id }) => id));
    expect([...EXEMPT_ROWS].sort()).toEqual([...new Set(PARITY_EXEMPTIONS.map(exemption => exemption.criterion))].filter(id => !skillList.has(id)).sort());
    expect(parityRunners('waits', 'U27')).toEqual(BUILT_IN_RUNNER_IDS);
    expect(parityRunners('workflow-autonomous', 'A9')).toEqual(BUILT_IN_RUNNER_IDS);
    expect(parityRunners('waits', undefined)).toEqual(BUILT_IN_RUNNER_IDS);
    expect(parityRunners('waits', 'U2')).toEqual(SHARED_RUNNERS);
    expect(parityRunners('server-contract', 'R1')).toEqual([NO_SESSION_RUNNER]);
  });

  it('runs shared rows on the scenario runner alone and every-runner rows on any other custom runner (hearsay-tools/squawk#3899, hearsay-tools/squawk#4177)', () => {
    expect(runsOn('harness:run', 'R1', 'custom')).toBe(true);
    expect(runsOn('waits', 'U27', 'custom')).toBe(true);
    expect(runsOn('waits', undefined, 'custom')).toBe(true);
    expect(runsOn('waits', 'U2', 'custom')).toBe(false);
    expect(runsOn('server-contract', 'R1', 'custom')).toBe(false);
    expect(runsOn('waits', 'U2', SCENARIO_RUNNER)).toBe(true);
    expect(runsOn('server-contract', 'R1', SCENARIO_RUNNER)).toBe(true);
    expect(runsOn('harness:run', 'R1', SCENARIO_RUNNER)).toBe(false);
    expect(runsOn('waits', 'U27', SCENARIO_RUNNER)).toBe(false);
    for (const runner of BUILT_IN_RUNNER_IDS) expect(runsOn('waits', 'U2', runner)).toBe(false);
  });

  // A row whose scenario runs the runner's own code cannot be shared: a provider error is mapped by
  // each runner, and a native ask or native subagents exist only where the facts say. Every
  // registered row a catalog below lists is held to that, so a new shared row of this kind fails here.
  it('runs every registered row whose scenario runs runner code on every runner', () => {
    const shared = [...familyRowScenarios()].flatMap(([family, rows]) => [...rows]
      .filter(([row, scenarios]) => [...scenarios].some(scenario => SCENARIO_CLASSES[scenario][0] === 'runner-code')
        && parityRunners(family as ParityFamilyName, row).length !== BUILT_IN_RUNNER_IDS.length)
      .map(([row, scenarios]) => `${family} ${row} (${[...scenarios].join(', ')})`));
    expect(shared).toEqual([]);
    expect(familyRowCatalog().get('ci-wait-failure')).toEqual(new Set(['R72', 'R73', 'R74', 'R75', 'R76']));
    // Complete: every shared family is checked, and every shared row it lists has a known scenario.
    const checked = familyRowScenarios();
    expect(Object.entries(PARITY_FAMILIES).filter(([family, entry]) => entry.class === 'shared' && !checked.has(family)).map(([family]) => family)).toEqual([]);
    expect([...checked].flatMap(([family, rows]) => [...rows]
      .filter(([row, scenarios]) => scenarios.size === 0 && parityRunners(family as ParityFamilyName, row).length !== BUILT_IN_RUNNER_IDS.length)
      .map(([row]) => `${family} ${row}`))).toEqual([]);
    expect(familyRowCatalog().get('resume-diagnostics')).toEqual(new Set(['R85', 'R86', 'R87', 'R88', 'R89', 'R90', 'R91']));
  });

  it('classes every scenario a native mock declares, and every scenario a row drives', () => {
    // The adapters are the registered runners' `mock` parts: a test file that registered fewer would declare fewer scenarios.
    expect(Object.keys(HARNESS_ADAPTERS).filter(id => id !== SCENARIO_RUNNER)).toEqual([...BUILT_IN_RUNNER_IDS]);
    const declared = new Set(Object.values(HARNESS_ADAPTERS).flatMap(adapter => Object.keys(adapter.scenarios)));
    expect([...declared].filter(name => !Object.hasOwn(SCENARIO_CLASSES, name))).toEqual([]);
    expect(parityRowScenarios().filter(row => !Object.hasOwn(SCENARIO_CLASSES, row.scenario)).map(row => row.id)).toEqual([]);
    for (const [name, [kind, why]] of Object.entries(SCENARIO_CLASSES) as Array<[ScenarioName, readonly [string, string]]>) {
      expect(['runner-code', 'shared'], name).toContain(kind);
      expect(why.length, name).toBeGreaterThan(10);
    }
  });

  // cez/runner-fact-combination lets a reported function pass only with a reason. A real combination
  // also names a registered row of a classified family that runs on every runner; a family with no
  // row catalog here fails closed. A false positive (an unrelated same-named key) names no row.
  it('gives every fact-combination exception a reason, and a real one a registered row on every runner', () => {
    expect(combinationRowProblems(COMBINATION_ROWS)).toEqual([]);
    const real = (row: string): CombinationException => ({ reason: 'decides on two facts together', row });
    expect(combinationRowProblems({ 'a#f': real('harness:run R1'), 'b#g': real('waits U1'), 'c#h': real('workflow-followup H1'),
      'd#i': { reason: 'options.mode is the CLI mode, not a delivery mode' } })).toEqual([]);
    expect(combinationRowProblems({ 'a#f': real('waits') })).toEqual(['a#f: "waits" names no row id']);
    expect(combinationRowProblems({ 'a#f': real('harness:contract S999') })).toEqual(['a#f: S999 is not a registered row of harness:contract']);
    expect(combinationRowProblems({ 'a#f': real('waits U2') })).toEqual(['a#f: waits U2 does not run on every runner']);
    expect(combinationRowProblems({ 'a#f': real('nowhere R1') })).toEqual(['a#f: nowhere is not a classified family']);
    expect(combinationRowProblems({ 'a#f': real('ci-wait-retry R92') })).toEqual(['a#f: ci-wait-retry has no row catalog here; add one before naming its rows']);
    expect(combinationRowProblems({ 'a#f': { reason: ' ' } })).toEqual(['a#f: the exception gives no reason']);
  });
});


/**
 * The scenarios each registered row drives, by family. A family with its own criteria table reads
 * the row's scenario there. The others (harness groups, CI failure, resume diagnostics) read the
 * matrix inventory, where an id two families reuse (R85: resume diagnostics and CI rerun) carries
 * every scenario listed for it, so the check fails closed.
 */
function familyRowScenarios(): Map<string, Map<string, Set<ScenarioName>>> {
  const inventory = new Map<string, Set<ScenarioName>>();
  for (const row of parityRowScenarios()) inventory.set(row.id, (inventory.get(row.id) ?? new Set()).add(row.scenario));
  const tables = familyTables();
  const scanned = Object.entries(SCANNED_KITS).map(([family, files]) => [family, new Map([['*', kitScenarios(files)]])] as const);
  return new Map([...scanned, ...[...familyRowCatalog()].map(([family, rows]) => {
    const own = tables[family];
    return [family, new Map([...rows].map(row => {
      const listed = own?.filter(entry => entry.id === row).map(entry => entry.scenario);
      return [row, new Set(listed?.length ? listed : inventory.get(row) ?? [])];
    }))] as const;
  })]);
}

/**
 * Shared families whose rows no criteria table lists, with the kit files that hold their cells.
 * Their one pseudo-row `*` stands for every row, and carries every scenario name its kit source
 * spells (`scenarios.baseline`, `'cezar-done'`), so a kit that starts driving runner code fails.
 * `mock:ci-wait` is the dry-run mock's `squawk_wait` call, counted as `cezar-wait`.
 */
const SCANNED_KITS: Record<string, readonly string[]> = {
  'ci-wait-conflict': ['workflows/ci-wait-conflict-parity.testkit.ts'],
  'ci-wait-rerun': ['workflows/ci-wait-rerun-parity.testkit.ts'],
  'ci-wait-retry': ['workflows/ci-wait-retry-parity.test.ts'],
  'pr-merge-wait': ['workflows/pr-merge-wait-parity.test.ts'],
  'worker-reboot': ['workflows/worker-reboot-parity.testkit.ts'],
  'worker-restart': ['workflows/worker-restart-parity.testkit.ts'],
  'session-context': ['workflows/session-context-cells.testkit.ts'],
};

function kitScenarios(files: readonly string[]): Set<ScenarioName> {
  const names = Object.keys(SCENARIO_CLASSES) as ScenarioName[];
  const found = new Set<ScenarioName>();
  for (const file of files) {
    const source = readFileSync(join(src, file), 'utf8');
    for (const name of names) {
      if (source.includes(`'${name}'`) || source.includes(`"${name}"`) || new RegExp(`\\.${name.replace(/-/g, '\\-')}\\b(?!-)`).test(source)) found.add(name);
    }
    if (source.includes('mock:ci-wait')) found.add('cezar-wait');
  }
  return found;
}

/** The criteria tables that list a family's rows with their scenarios. */
function familyTables(): Record<string, ReadonlyArray<{ id: string; scenario: ScenarioName }>> {
  return {
    waits: WAIT_CRITERIA, 'workflow-autonomous': AUTONOMOUS_CRITERIA, 'workflow-ask': WORKFLOW_ASK_CRITERIA,
    'workflow-final-message': FINAL_MESSAGE_CRITERIA, 'workflow-followup': FOLLOWUP_CRITERIA, 'workflow-no-progress': NO_PROGRESS_CRITERIA,
    'workflow-step-completion': STEP_COMPLETION_CRITERIA, 'workflow-timeout': WORKFLOW_TIMEOUT_CRITERIA, 'skill-resume': SKILL_RESUME_CRITERIA,
    'skill-provision': SKILL_PROVISION_CRITERIA, 'worktree-setup': WORKTREE_SETUP_CRITERIA, 'runner-shutdown': SHUTDOWN_CRITERIA,
    'model-refusal': MODEL_REFUSAL_CRITERIA,
    'monitoring-turn': [...MONITORING_TURN_CRITERIA, ...MONITORING_ORDER_CRITERIA, ...MONITORING_ACK_CRITERIA],
  };
}

/** Row ids each family registers, where this guard can list them. */
function familyRowCatalog(): Map<string, Set<string>> {
  const ids = (rows: ReadonlyArray<{ id: string }>) => new Set(rows.map(row => row.id));
  const catalog = new Map<string, Set<string>>([...harnessGroupRows()].map(([group, rows]) => [`harness:${group}`, rows]));
  catalog.set('ci-wait-failure', new Set(Object.values(CI_FAILURE_GROUPS).flat().map(ciFailureRowId)));
  catalog.set('resume-diagnostics', new Set(collectResumeDiagnosticsTitles().map(parityRowId).filter((row): row is string => row !== undefined)));
  for (const [family, rows] of Object.entries(familyTables())) catalog.set(family, ids(rows));
  return catalog;
}

/** Each exception with no reason, or whose row is not `<family> <row>`: a registered row of a classified family that runs on every runner. */
function combinationRowProblems(exceptions: Readonly<Record<string, CombinationException>>): string[] {
  const catalog = familyRowCatalog();
  return Object.entries(exceptions).flatMap(([site, { reason, row: entry }]) => {
    if (!reason.trim()) return [`${site}: the exception gives no reason`];
    if (entry === undefined) return [];
    const [family = '', row, ...rest] = entry.split(' ');
    if (!Object.hasOwn(PARITY_FAMILIES, family)) return [`${site}: ${family} is not a classified family`];
    if (row === undefined || rest.length) return [`${site}: "${entry}" names no row id`];
    const registered = catalog.get(family);
    if (!registered) return [`${site}: ${family} has no row catalog here; add one before naming its rows`];
    if (!registered.has(row)) return [`${site}: ${row} is not a registered row of ${family}`];
    if (parityRunners(family as ParityFamilyName, row).length !== BUILT_IN_RUNNER_IDS.length) return [`${site}: ${entry} does not run on every runner`];
    return [];
  });
}

/** Each problem with the fact-value unit tests: a declared value with none, a value no runner or
 *  only the scenario runner declares, and a file that is missing, a parity file or silent on its value. */
function factValueProblems(tests: Readonly<Record<TurnPathFact, Readonly<Record<string, readonly string[]>>>>, table: Readonly<Record<string, RunnerFacts>>): string[] {
  const declared = turnPathValues(Object.keys(table), table);
  const own = turnPathValues([SCENARIO_RUNNER], table);
  return (Object.keys(declared) as TurnPathFact[]).flatMap(fact => {
    const named = tests[fact];
    const missing = [...declared[fact]].filter(value => !own[fact].has(value) && !named[value]?.length)
      .map(value => `${fact} ${value}: no unit test is named`);
    const wrong = Object.entries(named).flatMap(([value, files]) => {
      if (!declared[fact].has(value)) return [`${fact} ${value}: no runner declares it`];
      if (own[fact].has(value)) return [`${fact} ${value}: the scenario runner ${SCENARIO_RUNNER} declares it, so its parity rows test it`];
      return files.flatMap(file => {
        if (!existsSync(join(src, file))) return [`${fact} ${value}: ${file} does not exist`];
        if (file.endsWith('-parity.test.ts')) return [`${fact} ${value}: ${file} is a parity file`];
        return readFileSync(join(src, file), 'utf8').includes(`'${value}'`) ? [] : [`${fact} ${value}: ${file} does not spell '${value}'`];
      });
    });
    return [...missing, ...wrong];
  });
}
