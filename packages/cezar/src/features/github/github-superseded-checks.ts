import { z } from '@hearsay-tools/squawk/plugin';
import { checkVerdict } from './github-check-verdict.ts';

/**
 * One superseded-cancel rule for every reader of a head's checks (hearsay-tools/squawk#5425).
 * GitHub's `statusCheckRollup` leaves out `pull_request_review_comment` runs, so a run that a
 * `cancel-in-progress` group cancelled can look unreplaced there. The head's check suites list every run.
 */

/** One run of a named check on one head, with GitHub's raw status, conclusion and details link. */
export type CheckRun = { name: string; workflow: string; startedAt: string; cancelled: boolean; status: string; conclusion: string; link: string };

/** The most cancelled check names one read asks about; more names keep the rollup-only result. */
export const SUPERSEDED_NAME_LIMIT = 10;

/**
 * The newest later, not cancelled run of the same check and workflow that replaced the cancelled
 * `run`; undefined when `run` is not cancelled or nothing replaced it. A reader shows the replacement
 * in place of `run`, so a required check never goes missing (hearsay-tools/squawk#5425).
 */
export function supersedingRun(run: CheckRun, runs: readonly CheckRun[]): CheckRun | undefined {
  if (!run.cancelled || !run.name || !run.workflow || !run.startedAt) return undefined;
  let newest: CheckRun | undefined;
  for (const other of runs) {
    if (other === run || other.name !== run.name || other.workflow !== run.workflow || other.cancelled) continue;
    if (!other.startedAt || other.startedAt <= run.startedAt) continue;
    if (!newest || other.startedAt > newest.startedAt) newest = other;
  }
  return newest;
}

/** True when a later, not cancelled run of the same check and workflow replaced the cancelled `run`. */
export function isSupersededRun(run: CheckRun, runs: readonly CheckRun[]): boolean {
  return supersedingRun(run, runs) !== undefined;
}

/**
 * A reader's rows with each replaced cancelled row gone, judged over the rows and `extra` runs: dropped
 * when the replacement is a row already, else shown as the replacement, so a required check stays present.
 */
export function replaceSupersededRuns<Row>(
  rows: readonly Row[],
  extra: readonly CheckRun[],
  toRun: (row: Row) => CheckRun,
  toRow: (replacement: CheckRun, replaced: Row) => Row,
): Row[] {
  const rowRuns = rows.map(toRun);
  const fromRows = new Set(rowRuns);
  const runs = [...rowRuns, ...extra];
  return rows.flatMap((row, index) => {
    const replacement = supersedingRun(rowRuns[index]!, runs);
    if (!replacement) return [row];
    return fromRows.has(replacement) ? [] : [toRow(replacement, row)];
  });
}

const SUPERSEDED_RESPONSE_JQ = '[.data.repository.object.checkSuites.nodes[]? | (.workflowRun.workflow.name // "") as $w | del(.workflowRun) | .[] | .nodes[]? | '
  + '[.name, $w, .status, (.conclusion // ""), (.startedAt // ""), (.detailsUrl // "")]] | @json';
// [name, workflow, status, conclusion, startedAt, detailsUrl]
const supersededRunsSchema = z.array(z.tuple([z.string(), z.string(), z.string(), z.string(), z.string(), z.string()]));

/** The query text depends on the count of names only; each name travels as a variable. */
function supersededQuery(count: number): string {
  const indexes = Array.from({ length: count }, (_, index) => index);
  const declared = indexes.map(index => `$n${index}:String!`).join(',');
  const fields = indexes.map(index => `c${index}:checkRuns(first:100,filterBy:{checkName:$n${index}}){nodes{name status conclusion startedAt detailsUrl}}`).join(' ');
  return `query($owner:String!,$repo:String!,$sha:GitObjectID!,${declared}){repository(owner:$owner,name:$repo){object(oid:$sha){...on Commit{checkSuites(first:100){nodes{workflowRun{workflow{name}} ${fields}}}}}}}`;
}

/**
 * The gh argv that reads every run of the given check names on one head, or undefined when there
 * are none or too many to ask about.
 */
export function supersededChecksArgs(pr: { repository: string; headSha: string }, names: readonly string[]): string[] | undefined {
  const distinct = [...new Set(names)];
  if (distinct.length === 0 || distinct.length > SUPERSEDED_NAME_LIMIT) return undefined;
  const [owner, repo] = pr.repository.split('/');
  // -f keeps every value a string; gh's -F would read an all-digit name or SHA as a number.
  return ['api', 'graphql', '--hostname', 'github.com', '-f', `query=${supersededQuery(distinct.length)}`,
    '-f', `owner=${owner}`, '-f', `repo=${repo}`, '-f', `sha=${pr.headSha}`,
    ...distinct.flatMap((name, index) => ['-f', `n${index}=${name}`]),
    '--jq', SUPERSEDED_RESPONSE_JQ];
}

/** The runs of `supersededChecksArgs`, or undefined when the answer is malformed. */
export function parseSupersededRuns(text: string): CheckRun[] | undefined {
  try {
    const tuples = supersededRunsSchema.parse(JSON.parse(text.trim()));
    return tuples.map(([name, workflow, status, conclusion, startedAt, link]) =>
      ({ name, workflow, startedAt, status, conclusion, link, cancelled: checkVerdict((conclusion || status).toUpperCase()) === 'cancelled' }));
  } catch { return undefined; }
}
