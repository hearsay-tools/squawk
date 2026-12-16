import { z } from '@hearsay-tools/squawk/plugin';

/**
 * One superseded-cancel rule for every reader of a head's checks (hearsay-tools/squawk#5425).
 * GitHub's `statusCheckRollup` leaves out `pull_request_review_comment` runs, so a run that a
 * `cancel-in-progress` group cancelled can look unreplaced there. The head's check suites list every run.
 */

/** One run of a named check on one head. */
export type CheckRun = { name: string; workflow: string; startedAt: string; cancelled: boolean };

/** The most cancelled check names one read asks about; more names keep the rollup-only result. */
export const SUPERSEDED_NAME_LIMIT = 10;

/** True when `run` is a cancelled run that a later, not cancelled run of the same check and workflow replaced. */
export function isSupersededRun(run: CheckRun, runs: readonly CheckRun[]): boolean {
  if (!run.cancelled || !run.name || !run.workflow || !run.startedAt) return false;
  return runs.some(other => other !== run
    && other.name === run.name
    && other.workflow === run.workflow
    && !other.cancelled
    && Boolean(other.startedAt) && other.startedAt > run.startedAt);
}

const SUPERSEDED_RESPONSE_JQ = '[.data.repository.object.checkSuites.nodes[]? | (.workflowRun.workflow.name // "") as $w | del(.workflowRun) | .[] | .nodes[]? | '
  + '[.name, $w, .status, (.conclusion // ""), (.startedAt // "")]] | @json';
// [name, workflow, status, conclusion, startedAt]
const supersededRunsSchema = z.array(z.tuple([z.string(), z.string(), z.string(), z.string(), z.string()]));

/** The query text depends on the count of names only; each name travels as a variable. */
function supersededQuery(count: number): string {
  const indexes = Array.from({ length: count }, (_, index) => index);
  const declared = indexes.map(index => `$n${index}:String!`).join(',');
  const fields = indexes.map(index => `c${index}:checkRuns(first:100,filterBy:{checkName:$n${index}}){nodes{name status conclusion startedAt}}`).join(' ');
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
    return tuples.map(([name, workflow, status, conclusion, startedAt]) =>
      ({ name, workflow, startedAt, cancelled: (conclusion || status).toUpperCase() === 'CANCELLED' }));
  } catch { return undefined; }
}
