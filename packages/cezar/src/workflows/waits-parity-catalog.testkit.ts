import { registeredRunners } from '../core/runner-registry.ts';
import type { it as registerTest } from 'vitest';
import type { RunnerDefinition } from '../core/runner-definition.ts';
import { familyCells, SHARED_RUNNERS } from '../core/parity-classes.testkit.ts';

// The catalog of the wait parity cells: their parts, files, row families and folds. It loads no
// cells, so a file reads it without the fixture (hearsay-tools/cezarion#3242).
// Six base parts cover registration/budgets, input, delivery/failures, asks/replies,
// done and answers. Seven worker parts cover mixed waits/notices, recovery, conversations,
// refusals/requests, completion, completion replies and closed-session recovery/fallback (hearsay-tools/cezarion#2519).
// Earlier runner/base/worker splits: hearsay-tools/cezarion#1301, hearsay-tools/cezarion#1288.
// Process and entry axes stay separate (hearsay-tools/cezarion#1525); the once file
// checks registration and runs the single-runner cells.
export const WAIT_PARITY_PARTS = ['registration', 'input', 'delivery', 'asks', 'done', 'answers', 'mixed', 'recovery', 'conversations', 'refusal', 'completion', 'completion-replies', 'closed', 'process', 'deadlines', 'entries'] as const;
export type WaitParityPart = typeof WAIT_PARITY_PARTS[number];
/** One part's cells, registered for each runner in `runners`. */
export type WaitCells = (runners: string[], it?: typeof registerTest) => void;
export const WAIT_PARITY_FILES = Object.fromEntries(
  WAIT_PARITY_PARTS.map(part => [part, (runner: string) => `waits-${runner}-${part}-parity.test.ts`]),
) as Record<WaitParityPart, (runner: string) => string>;
/** The module of each part's cells. A part's test files import it first, and a family file imports its part's. */
export const waitPartModule = (part: WaitParityPart): string => `waits-parity-${part}-cells.testkit.ts`;

/** The row families of the parts a fold splits, keyed by the row's criterion (an entry row's
 *  second criterion, after U27). Every row of such a part is in exactly one family. */
export const ROW_FAMILIES = {
  registration: { wire: ['U1', 'U4', 'U26'], limits: ['U28w', 'U28r', 'U28p', 'U10', 'U16', 'U16b'] },
  mixed: { messages: ['U3w'], notices: ['U3n', 'U3r', 'U3d'], waits: ['U2w', 'U2t', 'U2c', 'U7w'] },
  asks: { opens: ['U7h', 'U7k', 'U7a'], ends: ['U9h', 'U18'], nudges: ['U5a', 'U5c', 'U5d', 'U17', 'U15'] },
  closed: { bound: ['U22c', 'U22f'], continue: ['U22k', 'U22x'], resume: ['U22r', 'U24', 'U24r', 'U25'] },
  entries: { completion: ['U6'], timer: ['U11'], refusals: ['U20', 'U20u'], 'no-wait': ['U5', 'accepted'] },
} as const satisfies Partial<Record<WaitParityPart, Record<string, readonly string[]>>>;
export type FamilyPart = keyof typeof ROW_FAMILIES;
export type RowFamily = { [P in FamilyPart]: keyof typeof ROW_FAMILIES[P] }[FamilyPart];

/** The parts whose rows a runner that is not folded runs from one file per row family: the
 *  claude closed part in one file reached CI's per-file cap (hearsay-tools/squawk#3683). */
export const FAMILY_FILE_PARTS: readonly FamilyPart[] = ['closed'];
/** The row families of a part that runs one file per family, or none for a part with one file. */
export const fileFamilies = (part: WaitParityPart): readonly RowFamily[] =>
  (FAMILY_FILE_PARTS as readonly WaitParityPart[]).includes(part) ? Object.keys(ROW_FAMILIES[part as FamilyPart]) as RowFamily[] : [];
export const waitFamilyFile = (runner: string, part: WaitParityPart, family: RowFamily): string => `waits-${runner}-${part}-${family}-parity.test.ts`;

/**
 * A runner other than the scenario runner runs only the rows that run on every runner, a few per
 * part (hearsay-tools/cezarion#2991, `docs/adr/0063-one-scenario-runner.md`). Its parts fold into
 * the groups below, one file each: fewer per-file setups, while each file stays well under CI's
 * per-file cap (`FILE_DURATION_LIMIT_MS` in `.github/scripts/vitest-file-duration.mjs`, 60 s with
 * coverage on). Every part is in one group, or splits by row family (`ROW_FAMILIES`) across groups,
 * as `entries` does. Most rows start real native sessions, so a group's time grows with its rows:
 * `deliveries` and `workers` in one group reached the cap. The guard computes the folded runners
 * from the class table and their files from these groups.
 */
/** The registered runners that fold their wait lists, beyond the shared ones. Read at call time: the roster is the registry's. */
export const foldedWaitRunners = (): readonly string[] => registeredRunners().map(({ id }) => id).filter(runner => !SHARED_RUNNERS.includes(runner));
type WaitFoldGroup = {
  readonly parts?: readonly WaitParityPart[];
  readonly families?: { readonly [P in FamilyPart]?: readonly (keyof typeof ROW_FAMILIES[P])[] };
};
export const WAIT_FOLDS = {
  base: { parts: ['registration', 'input', 'asks', 'done', 'answers', 'process', 'deadlines'] },
  deliveries: { parts: ['delivery', 'refusal', 'completion', 'completion-replies'] },
  workers: { parts: ['mixed', 'recovery', 'conversations', 'closed'] },
  'entries-refusals': { families: { entries: ['refusals', 'no-wait'] } },
  'entries-nudges': { families: { entries: ['completion', 'timer'] } },
} as const satisfies Record<string, WaitFoldGroup>;
export type WaitFold = keyof typeof WAIT_FOLDS;
export const foldedWaitFile = (runner: string, fold: WaitFold): string => `waits-${runner}-every-runner-${fold}-parity.test.ts`;
export const folded = (runner: string): boolean => foldedWaitRunners().includes(runner);
/** The module of each fold's parts. A folded runner's file imports the one of its fold. */
export const waitFoldModule = (fold: WaitFold): string => `waits-parity-${fold}-fold.testkit.ts`;
export type WaitPartScope = { runner: RunnerDefinition; part: WaitParityPart; family?: RowFamily };
export type WaitFoldScope = { runner: RunnerDefinition; part: 'every-runner'; fold: WaitFold };

/** The scenario runner's consolidated wait folds (`runners/fixture/waits-fixture-<fold>-parity.test.ts`). */
export const SHARED_WAIT_FOLDS = {
  base: { parts: ['registration', 'input', 'delivery', 'asks'] },
  outcomes: { parts: ['done', 'answers', 'process', 'deadlines'] },
  workers: { parts: ['mixed', 'recovery', 'conversations', 'refusal'] },
  completion: { parts: ['completion', 'completion-replies'] },
  closed: { parts: ['closed', 'entries'] },
} as const satisfies Record<string, WaitFoldGroup>;
export type SharedWaitFold = keyof typeof SHARED_WAIT_FOLDS;
export const sharedWaitFile = (runner: string, fold: SharedWaitFold): string => `waits-${runner}-${fold}-parity.test.ts`;
export const sharedWaitFoldModule = (fold: SharedWaitFold): string => `waits-parity-shared-${fold}-fold.testkit.ts`;
export type SharedWaitFoldScope = { runner: RunnerDefinition; part: 'shared'; fold: SharedWaitFold };

function registerFoldGroup(runner: string, fold: string, group: WaitFoldGroup, cells: Partial<Record<WaitParityPart, WaitCells>>, register: typeof registerTest): void {
  const partCells = (part: WaitParityPart): WaitCells => {
    const found = cells[part];
    if (found === undefined) throw Error(`The ${fold} fold needs the ${part} cells`);
    return found;
  };
  const classed = familyCells('waits', runner, register);
  for (const part of group.parts ?? []) partCells(part)([runner], classed);
  for (const [part, families] of Object.entries(group.families ?? {}) as Array<[FamilyPart, readonly RowFamily[]]>) {
    partCells(part)([runner], ((title: string, body: () => Promise<void>) => {
      if (families.includes(rowFamily(part, title))) classed(title, body);
    }) as typeof registerTest);
  }
}

/** Register a folded runner's cells of one group, each row only where its class runs it. */
export function foldCells(runner: string, fold: WaitFold, cells: Partial<Record<WaitParityPart, WaitCells>>, register: typeof registerTest): void {
  registerFoldGroup(runner, fold, WAIT_FOLDS[fold], cells, register);
}

/** Register the scenario runner's shared cells of one group. */
export function sharedFoldCells(runner: string, fold: SharedWaitFold, cells: Partial<Record<WaitParityPart, WaitCells>>, register: typeof registerTest): void {
  registerFoldGroup(runner, fold, SHARED_WAIT_FOLDS[fold], cells, register);
}

export function rowFamily(part: FamilyPart, title: string): RowFamily {
  const criterion = title.split(' ')[part === 'entries' ? 2 : 1]!;
  const families: Record<string, readonly string[]> = ROW_FAMILIES[part];
  const family = Object.keys(families).find(name => families[name]!.includes(criterion));
  if (family === undefined) throw Error(`Unclassified ${part} wait parity row: ${title}`);
  return family as RowFamily;
}
