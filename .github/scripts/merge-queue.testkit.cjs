'use strict';
const { mergeQueueAdmission } = require('./merge-queue-admission.cjs');
const SHA = 'a'.repeat(40), BASE = 'b'.repeat(40), HEAD = 'c'.repeat(40), MAIN = 'd'.repeat(40);
// Place the fixture's entry second, built on an entry whose group head is the fixture's base.
function secondEntry(s) {
  s.entry.position = 2;
  s.first = { id: 'first', position: 1, headCommit: { oid: BASE }, baseCommit: { oid: MAIN }, pullRequest: { number: 6, headRefOid: 'e'.repeat(40) } };
  s.entries = [s.first, s.entry];
}
// Place the fixture's entry third, built on entry 1 past an entry 2 that GitHub could not build (merge conflict).
function pastUnbuilt(s) {
  secondEntry(s); s.entry.position = 3;
  s.unbuilt = { id: 'unbuilt', position: 2, headCommit: null, baseCommit: { oid: BASE }, pullRequest: { number: 5, headRefOid: 'f'.repeat(40) } };
  s.entries = [s.first, s.unbuilt, s.entry];
}
function graphqlResponse(s, args) {
  if (args.query.includes('mergeQueue(')) return { data: { repository: { mergeQueue: {
    entries: { nodes: s.entries ?? [s.entry], pageInfo: { hasNextPage: false } },
  } } } };
  const firstPage = !!s.nextThreads && !args.variables.cursor;
  return { data: { repository: { pullRequest: { reviewThreads: {
    nodes: firstPage ? Array.from({ length: 100 }, (_, i) => ({ id: `first-${i}`, isResolved: true })) : s.threads,
    pageInfo: { hasNextPage: firstPage, endCursor: s.nextThreads ? 'next' : null },
  } } } } };
}
function fixture(fork = false) {
  const headRepo = fork ? 'fork/r' : 'o/r';
  const s = {
    group: { head_sha: SHA, base_sha: BASE, base_ref: 'refs/heads/main', head_ref: 'refs/heads/gh-readonly-queue/main/pr-7' },
    rules: [{ type: 'merge_queue', parameters: { merge_method: 'SQUASH', max_entries_to_build: 1,
      min_entries_to_merge: 1, max_entries_to_merge: 1, grouping_strategy: 'ALLGREEN', check_response_timeout_minutes: 45 } },
    { type: 'required_status_checks', parameters: { required_status_checks: [{ context: 'Unit, build, E2E, and package', integration_id: 15368 }] } },
    { type: 'pull_request', parameters: { required_review_thread_resolution: true } }],
    entry: { id: 'entry', position: 1, headCommit: { oid: SHA }, baseCommit: { oid: BASE }, pullRequest: { number: 7, headRefOid: HEAD } },
    pr: { number: 7, state: 'open', draft: false, base: { sha: BASE, ref: 'main', repo: { full_name: 'o/r' } }, head: { sha: HEAD, ref: 'feature', repo: { full_name: headRepo } } },
    run: { id: 20, run_attempt: 1, workflow_id: 3, path: '.github/workflows/ci.yml', event: 'pull_request',
      repository: { full_name: 'o/r' }, head_repository: { full_name: headRepo }, head_sha: HEAD, head_branch: 'feature',
      status: 'completed', conclusion: 'success', pull_requests: [{ number: 7, head: { sha: HEAD }, base: { ref: 'main' } }] },
    jobs: [{ id: 1, name: 'Unit, build, E2E, and package', status: 'completed', conclusion: 'success' }],
    threads: [], calls: [],
  };
  const github = { request: async (route, args) => {
    s.calls.push(route); s.onRead?.(route, args);
    if (s.fail) throw new Error('API unavailable');
    let data;
    if (route.endsWith('/rules/branches/{branch}')) data = s.rules;
    else if (route === 'POST /graphql') data = graphqlResponse(s, args);
    else if (route.endsWith('/pulls/{pull_number}')) data = s.pr;
    else if (route.endsWith('/workflows/{workflow_id}')) data = { id: 3, path: '.github/workflows/ci.yml', state: 'active' };
    else if (route.endsWith('/workflows/{workflow_id}/runs')) {
      const list = (s.runs ?? [s.run]).filter(r => !args?.event || r.event === args.event);
      data = { total_count: list.length, workflow_runs: list };
    }
    else if (route.endsWith('/runs/{run_id}/jobs')) data = { total_count: s.jobs.length, jobs: s.jobs };
    else if (route.endsWith('/runs/{run_id}')) data = s.run;
    else throw new Error(`unexpected ${route}`);
    return { data: structuredClone(data) };
  } };
  return { s, github, run: () => mergeQueueAdmission({ github, owner: 'o', repo: 'r', group: s.group, now: s.now ?? Date.now }) };
}
module.exports = { fixture, secondEntry, pastUnbuilt, SHA, BASE, HEAD, MAIN };
