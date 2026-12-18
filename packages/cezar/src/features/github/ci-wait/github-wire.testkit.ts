// Typed builders for the compacted GitHub wire that `GithubCiClient` parses (hearsay-tools/squawk#5536).
// Native Node runs this file for the `.mjs` gh fixtures, so it uses type-only imports and no TS-only runtime syntax.
import type { GithubCheckTuple, GithubRunTuple } from './github.ts';

const HEAD = 'a'.repeat(40);

/** One check row: `[type, id, name, workflow, status, conclusion, startedAt, link, required, event]`. Defaults to a passed `build`. */
export function checkTuple(over: {
  type?: GithubCheckTuple[0]; id?: number; name?: string; workflow?: string; status?: string; conclusion?: string;
  startedAt?: string; link?: string; required?: boolean; event?: string;
} = {}): GithubCheckTuple {
  const { type = 'c', id = 1, name = 'build', workflow = 'CI', status = 'COMPLETED', conclusion = 'SUCCESS', startedAt = '', link = '', required = false, event = 'pull_request' } = over;
  return [type, id, name, workflow, status, conclusion, startedAt, link, required, event];
}

/** One page of the checks query as its `--jq` program prints it. Defaults to the one passed `build` on a clean head. */
export function checksPage(over: {
  head?: string; mergeable?: 'MERGEABLE' | 'CONFLICTING' | 'UNKNOWN'; mergeStateStatus?: string; contexts?: GithubCheckTuple[];
} = {}): { head: string; mergeable: string; mergeStateStatus: string; contexts: GithubCheckTuple[] } {
  const { head = HEAD, mergeable = 'MERGEABLE', mergeStateStatus = 'CLEAN', contexts = [checkTuple()] } = over;
  return { head, mergeable, mergeStateStatus, contexts };
}

/** One workflow run row: `[id, status, head matches, workflow id, conclusion, workflow name, event]`. The workflow id defaults to the run id. */
export function runTuple(over: {
  id?: number; status?: string; headMatches?: boolean; workflowId?: number; conclusion?: string | null; workflow?: string; event?: string;
} = {}): GithubRunTuple {
  const { id = 1, status = 'completed', headMatches = true, workflowId = id, conclusion = null, workflow = 'CI', event = 'pull_request' } = over;
  return [id, status, headMatches, workflowId, conclusion, workflow, event];
}

/** One page of the Actions runs query. `total_count` defaults to the number of rows. */
export function runsPage(over: { total_count?: number; workflow_runs?: GithubRunTuple[] } = {}): { total_count: number; workflow_runs: GithubRunTuple[] } {
  const { workflow_runs = [], total_count = workflow_runs.length } = over;
  return { total_count, workflow_runs };
}

/** The `gh pr view --json url,number,headRefOid,mergeable,mergeStateStatus` answer. */
export function prMetadata(over: {
  url?: string; number?: number; headRefOid?: string; mergeable?: 'MERGEABLE' | 'CONFLICTING' | 'UNKNOWN'; mergeStateStatus?: string;
} = {}): { url: string; number: number; headRefOid: string; mergeable: string; mergeStateStatus: string } {
  const { url = 'https://github.com/org/repo/pull/12', number = 12, headRefOid = HEAD, mergeable = 'MERGEABLE', mergeStateStatus = 'CLEAN' } = over;
  return { url, number, headRefOid, mergeable, mergeStateStatus };
}
