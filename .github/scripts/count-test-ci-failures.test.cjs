const {test} = require('node:test');
const assert = require('node:assert/strict');
const {scan, parseArgs, formatReport, main} = require('./count-test-ci-failures.cjs');

const repo = 'owner/repo';
const root = `/repos/${repo}`;
const run = (id = 1, attempts = 2, extra = {}) => ({id, run_attempt: attempts, status: 'completed', conclusion: 'success', updated_at: '2026-10-23T00:00:00Z', ...extra});
const job = (id, attempt, extra = {}) => ({id, run_id: 1, run_attempt: attempt, name: `browser ${id}`, status: 'completed', conclusion: 'success', check_run_url: `https://api.github.com/repos/${repo}/check-runs/${id}`, ...extra});
const annotation = (title = '[e2e] live-preview.e2e.ts > preview') => ({annotation_level: 'failure', path: 'packages/web/e2e/agent-browser.ts', title, message: 'timeout'});

function fixture({annotations = [annotation()], secondJobs = [job(11, 1), job(12, 2)], firstJobs = [job(11, 1)], runs = [run()], broken, total = runs.length, workflow = 'ci.yml'} = {}) {
  const calls = [];
  return {calls, request(endpoint) {
    calls.push(endpoint);
    if (broken?.(endpoint)) throw new Error('unavailable');
    if (endpoint.includes(`/workflows/${workflow}/runs?`)) return {total_count: total, workflow_runs: runs};
    if (endpoint === `${root}/actions/runs/1/attempts/1`) return {...run(1, 1, {conclusion: 'failure'}), run_attempt: 1};
    if (endpoint.includes('/attempts/1/jobs?')) return {total_count: firstJobs.length, jobs: firstJobs};
    if (endpoint.includes('/attempts/2/jobs?')) return {total_count: secondJobs.length, jobs: secondJobs};
    if (endpoint === `${root}/actions/runs/1`) return runs[0];
    if (endpoint === `${root}/check-runs/11`) return {output: {annotations_count: annotations.length}};
    if (endpoint === `${root}/check-runs/12`) return {output: {annotations_count: 0}};
    if (endpoint.includes('/check-runs/11/annotations?')) return annotations;
    throw new Error(`Unexpected request: ${endpoint}`);
  }};
}
const options = {repo, testFile: 'live-preview.e2e.ts', runs: 20};

test('counts an earlier failed attempt even after success; retained jobs count once', async () => {
  const api = fixture();
  const result = await scan(options, api);
  assert.equal(result.complete, true);
  assert.equal(result.runsScanned, 1);
  assert.equal(result.failingRuns, 1);
  assert.equal(result.failingAttempts, 1);
  assert.equal(result.failures.length, 1);
  assert.equal(result.failures[0].attempt, 1);
  assert.equal(result.failures[0].jobId, 11);
  assert.equal(api.calls.filter(x => x === `${root}/check-runs/11`).length, 1);
  assert.match(formatReport(result), /1 of 1 runs/);
  assert.match(formatReport(result), /does not prove.*passed/);
});

test('file matching is literal and does not attribute helper stack references', async () => {
  const result = await scan(options, fixture({annotations: [annotation('[e2e] not-live-preview.e2e.ts > x'), annotation('[e2e] live-previewXe2eXts > x'), {...annotation('other.e2e.ts > x'), message: 'at live-preview.e2e.ts:12'}]}));
  assert.equal(result.failures.length, 0);
});

test('unavailable annotations and in-progress runs leave explicit incomplete coverage', async () => {
  const missing = await scan(options, fixture({broken: x => x.includes('/annotations?')}));
  assert.equal(missing.complete, false);
  assert.match(missing.problems.join('\n'), /unavailable/);
  assert.equal((await scan(options, fixture({runs: [{...run(), status: 'in_progress'}]}))).complete, false);
});

test('request, time, and date-cap limits leave incomplete coverage', async () => {
  assert.equal((await scan(options, {...fixture(), maxRequests: 1})).complete, false);
  let time = 0;
  assert.equal((await scan(options, {...fixture(), now: () => time++ * 1000, durationMs: 1})).complete, false);
  assert.equal((await scan({...options, runs: undefined, since: '2026-10-22T00:00:00Z', until: '2026-10-23T00:00:00Z'}, fixture({total: 1000}))).complete, false);
});

test('CLI parses test, step, reruns, workflow, and concurrency options and rejects invalid inputs', () => {
  assert.deepEqual(parseArgs(['x.test.ts', '--repo', repo]), {mode: 'test', testFile: 'x.test.ts', repo, workflow: 'ci.yml', concurrency: 6, runs: 20});
  assert.deepEqual(parseArgs(['--step', 'Install pnpm', '--workflow', 'full-suite.yml', '--concurrency', '4', '--no-progress', '--since', '2026-10-22T00:00:00Z', '--until', '2026-10-23T00:00:00Z']), {
    mode: 'step', stepPattern: 'Install pnpm', workflow: 'full-suite.yml', concurrency: 4, progress: false, since: '2026-10-22T00:00:00Z', until: '2026-10-23T00:00:00Z',
  });
  assert.deepEqual(parseArgs(['--reruns', '--workflow', 'nightly.yml', '--runs', '10']), {mode: 'reruns', workflow: 'nightly.yml', concurrency: 6, runs: 10});
  assert.throws(() => parseArgs(['x', '--runs', '0']));
  assert.throws(() => parseArgs(['x', '--since', '2026-01-01']));
  assert.throws(() => parseArgs(['x', '--since', '2026-01-01T00:00:00Z', '--until', '2026-01-02T00:00:00Z', '--runs', '2']));
  assert.throws(() => parseArgs(['x.test.ts', '--step', 'pnpm']));
  assert.throws(() => parseArgs(['--step', '[invalid']));
  assert.throws(() => parseArgs(['--reruns', '--step', 'pnpm']));
  assert.throws(() => parseArgs(['--reruns', '--concurrency', '11']));
  assert.throws(() => parseArgs(['--reruns', '--workflow', '../bad.yml']));
});

test('paginates runs, jobs and annotations and keeps distinct count units', async () => {
  const calls = [];
  const many = Array.from({length: 101}, (_, i) => ({...run(i + 1, 1)}));
  const result = await scan({...options, runs: 101}, {request(endpoint) {
    calls.push(endpoint);
    const url = new URL(endpoint, 'https://api.github.com');
    const page = Number(url.searchParams.get('page'));
    if (url.pathname.endsWith('/workflows/ci.yml/runs')) return {total_count: 101, workflow_runs: page === 1 ? many.slice(0, 100) : many.slice(100)};
    if (url.pathname.endsWith('/jobs')) {
      const runId = Number(url.pathname.split('/')[6]);
      const jobs = runId === 1 ? Array.from({length: 101}, (_, i) => ({...job(i + 11, 1)})) : [];
      return {total_count: jobs.length, jobs: jobs.slice((page - 1) * 100, page * 100)};
    }
    if (url.pathname.includes('/annotations')) return Array.from({length: page === 1 ? 100 : 1}, () => annotation());
    if (url.pathname.includes('/check-runs/')) return {output: {annotations_count: url.pathname.endsWith('/11') ? 101 : 0}};
    const id = Number(url.pathname.split('/').at(-1));
    return run(id, 1);
  }});
  assert.equal(result.complete, true, result.problems.join('\n'));
  assert.equal(result.runsScanned, 101);
  assert.equal(result.failingRuns, 1);
  assert.equal(result.failingAttempts, 1);
  assert.equal(result.failures.length, 101);
  for (const kind of ['runs', 'jobs', 'annotations']) assert.ok(calls.some(x => x.includes(`${kind}?per_page=100&page=2`)), kind);
});

test('partial job pages, missing annotation rows and changed metadata are incomplete', async () => {
  const cases = [
    (endpoint, data) => (endpoint.includes('/jobs?') ? {...data, total_count: data.total_count + 1} : data),
    (endpoint, data) => (endpoint.endsWith('/check-runs/11') ? {output: {annotations_count: 2}} : data),
    (endpoint, data) => (endpoint === `${root}/actions/runs/1` ? {...data, run_attempt: 3} : data),
  ];
  for (const change of cases) {
    const api = fixture();
    const result = await scan(options, {request: endpoint => change(endpoint, api.request(endpoint))});
    assert.equal(result.complete, false);
  }
});

test('CLI uses only GET API calls, prints progress to stderr, and exits nonzero for incomplete evidence', async () => {
  const api = fixture();
  let output = '';
  let progress = '';
  const gh = args => {
    if (args[0] === 'repo') return repo;
    assert.deepEqual(args.slice(0, 3), ['api', '--method', 'GET']);
    return JSON.stringify(api.request(args[3]));
  };
  assert.equal(await main(['live-preview.e2e.ts'], {gh, stdout: text => { output += text; }, stderr: text => { progress += text; }}), 0);
  assert.match(output, /Run 1, attempt 1, job 11/);
  assert.match(progress, /Listing ci\.yml runs[\s\S]*Found 1 run\(s\)[\s\S]*Progress: 1\/1 runs/);
  progress = '';
  assert.equal(await main(['live-preview.e2e.ts', '--no-progress'], {gh, stdout: () => {}, stderr: text => { progress += text; }}), 0);
  assert.equal(progress, '');
  output = '';
  assert.equal(await main(['live-preview.e2e.ts', '--repo', repo], {gh: () => { throw new Error('private diagnostic'); }, stdout: text => { output += text; }, stderr: () => {}}), 1);
  assert.match(output, /INCOMPLETE/);
  assert.doesNotMatch(output, /private diagnostic/);
});

test('separates failing attempts from failing runs and preserves historical attempt evidence', async () => {
  const api = fixture({secondJobs: [job(12, 2)]});
  const result = await scan(options, {request(endpoint) {
    if (endpoint === `${root}/check-runs/12`) return {output: {annotations_count: 1}};
    if (endpoint.includes('/check-runs/12/annotations?')) return [annotation()];
    return api.request(endpoint);
  }});
  assert.equal(result.complete, true);
  assert.equal(result.failingRuns, 1);
  assert.equal(result.failingAttempts, 2);
  assert.equal(result.failures.length, 2);
});

test('step mode counts failed/cancelled steps across all attempts without fetching check-runs', async () => {
  const firstJobs = [job(11, 1, {name: 'Typecheck', conclusion: 'failure', steps: [
    {name: 'Set up pnpm', conclusion: 'success'},
    {name: 'Install pnpm dependencies', conclusion: 'failure'},
  ]})];
  const secondJobs = [job(12, 2, {name: 'Typecheck', conclusion: 'cancelled', steps: [
    {name: 'Install pnpm dependencies', conclusion: 'cancelled'},
  ]})];
  const api = fixture({firstJobs, secondJobs});
  const result = await scan({repo, mode: 'step', stepPattern: 'Install pnpm', since: '2026-10-22T00:00:00Z', until: '2026-10-23T00:00:00Z'}, api);
  assert.equal(result.complete, true);
  assert.equal(result.failingRuns, 1);
  assert.equal(result.failingAttempts, 2);
  assert.equal(result.failures.length, 2);
  assert.equal(api.calls.some(c => c.includes('/check-runs/')), false);
  assert.ok(api.calls[0].includes('created=2026-10-22T00%3A00%3A00Z..2026-10-23T00%3A00%3A00Z'));
  const text = formatReport(result);
  assert.match(text, /step "Install pnpm dependencies" \[failure\]/);
  assert.match(text, /step "Install pnpm dependencies" \[cancelled\]/);
});

test('reruns mode measures run_attempt > 1, attempt-1 failures, and flaky recoveries on any workflow', async () => {
  const runs = [
    run(10, 2, {conclusion: 'success'}),
    run(11, 1, {conclusion: 'success'}),
    run(12, 1, {conclusion: 'failure'}),
  ];
  const calls = [];
  const result = await scan({repo, workflow: 'nightly.yml', mode: 'reruns', since: '2026-10-22T00:00:00Z', until: '2026-10-23T00:00:00Z'}, {
    request(endpoint) {
      calls.push(endpoint);
      if (endpoint.includes('/workflows/nightly.yml/runs?')) return {total_count: runs.length, workflow_runs: runs};
      if (endpoint === `${root}/actions/runs/10/attempts/1`) return run(10, 1, {conclusion: 'failure'});
      if (endpoint.includes('/runs/10/attempts/1/jobs?')) return {total_count: 1, jobs: [job(101, 1, {run_id: 10, name: 'Browser 1', conclusion: 'failure', steps: [{name: 'Run E2E', conclusion: 'failure'}]})]};
      if (endpoint === `${root}/actions/runs/10`) return runs[0];
      if (endpoint.includes('/runs/12/attempts/1/jobs?')) return {total_count: 1, jobs: [job(121, 1, {run_id: 12, name: 'Build', conclusion: 'failure', steps: [{name: 'npm run build', conclusion: 'failure'}]})]};
      if (endpoint === `${root}/actions/runs/12`) return runs[2];
      throw new Error(`Unexpected request: ${endpoint}`);
    },
  });
  assert.equal(result.complete, true, result.problems.join('\n'));
  assert.equal(result.runsScanned, 3);
  assert.equal(result.rerunRuns, 1);
  assert.equal(result.attempt1Failures, 2);
  assert.equal(result.flakyRecoveries, 1);
  assert.equal(result.latestFailures, 1);
  assert.equal(calls.some(c => c.includes('/runs/11/')), false, 'clean single-attempt passing runs skip job fetches');
  const text = formatReport(result);
  assert.match(text, /nightly\.yml in owner\/repo/);
  assert.match(text, /Run 10 .*\[FLAKY RECOVERY\]/);
  assert.match(text, /3 runs scanned; 1 with run_attempt > 1; 2 attempt-1 failures \(66\.7%\); 1 flaky recoveries; 1 latest-attempt failures\./);
});

test('bounds concurrent in-flight requests and stops cleanly on rate limit', async () => {
  const runs = Array.from({length: 6}, (_, i) => run(i + 1, 1, {conclusion: 'failure'}));
  let inFlight = 0;
  let peak = 0;
  const result = await scan({repo, mode: 'reruns', runs: 6, concurrency: 2}, {
    async request(endpoint) {
      inFlight++;
      peak = Math.max(peak, inFlight);
      await new Promise(resolve => setImmediate(resolve));
      inFlight--;
      if (endpoint.includes('/workflows/ci.yml/runs?')) return {total_count: runs.length, workflow_runs: runs};
      const id = Number(/\/runs\/(\d+)/.exec(endpoint)[1]);
      if (endpoint.includes('/jobs?')) return {total_count: 0, jobs: []};
      return runs[id - 1];
    },
  });
  assert.equal(result.complete, true);
  assert.ok(peak <= 2, `peak concurrency ${peak} exceeded 2`);
  let callsAfterLimit = 0;
  const limited = await scan({repo, mode: 'reruns', runs: 6, concurrency: 1}, {
    request(endpoint) {
      if (endpoint.includes('/workflows/ci.yml/runs?')) return {total_count: runs.length, workflow_runs: runs};
      callsAfterLimit++;
      const err = new Error('GitHub API rate limit reached');
      err.rateLimited = true;
      throw err;
    },
  });
  assert.equal(limited.complete, false);
  assert.equal(callsAfterLimit, 1);
  assert.match(limited.problems.join('\n'), /rate limit/);
});

test('settles all sibling annotation reads before finalizing when one job read fails', async () => {
  const twoJobs = [job(11, 1), job(12, 1)];
  const result = await scan({...options, concurrency: 2}, {
    async request(endpoint) {
      if (endpoint.includes('/workflows/ci.yml/runs?')) return {total_count: 1, workflow_runs: [run(1, 1)]};
      if (endpoint.includes('/attempts/1/jobs?')) return {total_count: 2, jobs: twoJobs};
      if (endpoint === `${root}/actions/runs/1`) return run(1, 1);
      if (endpoint === `${root}/check-runs/11`) throw new Error('check-run 11 failed');
      if (endpoint === `${root}/check-runs/12`) {
        await new Promise(resolve => setImmediate(resolve));
        return {output: {annotations_count: 1}};
      }
      if (endpoint.includes('/check-runs/12/annotations?')) return [annotation()];
      throw new Error(`Unexpected request: ${endpoint}`);
    },
  });
  assert.equal(result.complete, false);
  assert.equal(result.failingRuns, 1);
  assert.equal(result.failures.length, 1);
  assert.equal(result.failures[0].jobId, 12);
  assert.match(result.problems.join('\n'), /check-run 11 failed/);
});
