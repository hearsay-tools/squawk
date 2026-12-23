// Read-only evidence collector. An annotation is evidence of failure, never of a pass.
const {execFile} = require('node:child_process');
const {parseArgs: nodeParseArgs} = require('node:util');

const DEFAULT_LIMITS = {maxRequests: 1500, durationMs: 12 * 60 * 1000, concurrency: 6};
const MAX_CONCURRENCY = 10;
const DEFAULT_WORKFLOW = 'ci.yml';
const FAILED_CONCLUSIONS = new Set(['failure', 'cancelled', 'timed_out']);
const positiveId = value => Number.isSafeInteger(value) && value > 0;

function validUtcTimestamp(value) {
  return typeof value === 'string'
    && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/.test(value)
    && Number.isFinite(Date.parse(value))
    && new Date(value).toISOString().replace('.000Z', 'Z') === value;
}

function parseMode(values, positionals) {
  const hasFile = positionals.length > 0;
  const hasStep = values.step !== undefined;
  const hasReruns = Boolean(values.reruns);
  const count = Number(hasFile) + Number(hasStep) + Number(hasReruns);
  if (count !== 1) throw new Error('Choose exactly one mode: <test-file>, --step <regex>, or --reruns');
  if (hasFile) {
    if (positionals.length !== 1 || !/^[\w./-]+$/.test(positionals[0]) || positionals[0].startsWith('-')) {
      throw new Error('Supply one literal test-file name or path');
    }
    return {mode: 'test', testFile: positionals[0].replace(/^\.\//, '')};
  }
  if (hasStep) {
    if (!values.step) throw new Error('--step requires a non-empty regular expression');
    try { new RegExp(values.step); } catch { throw new Error(`Invalid --step regex: ${values.step}`); }
    return {mode: 'step', stepPattern: values.step};
  }
  return {mode: 'reruns'};
}

function parseWindow(values) {
  const dateMode = values.since !== undefined || values.until !== undefined;
  if (dateMode) {
    if (values.runs !== undefined || !validUtcTimestamp(values.since) || !validUtcTimestamp(values.until) || values.since > values.until) {
      throw new Error('Use --runs N OR --since/--until with ordered UTC timestamps (YYYY-MM-DDTHH:mm:ssZ)');
    }
    return {since: values.since, until: values.until};
  }
  if (values.runs !== undefined && (!/^\d+$/.test(values.runs) || !positiveId(Number(values.runs)) || Number(values.runs) > 1000)) {
    throw new Error('--runs must be 1..1000');
  }
  return {runs: Number(values.runs ?? 20)};
}

function parseArgs(argv) {
  const {values, positionals} = nodeParseArgs({args: argv, allowPositionals: true, options: {
    repo: {type: 'string'},
    workflow: {type: 'string'},
    runs: {type: 'string'},
    since: {type: 'string'},
    until: {type: 'string'},
    step: {type: 'string'},
    reruns: {type: 'boolean'},
    concurrency: {type: 'string'},
    'no-progress': {type: 'boolean'},
    help: {type: 'boolean'},
  }});
  if (values.help) return {help: true};
  if (values.repo && !/^[\w.-]+\/[\w.-]+$/.test(values.repo)) throw new Error('--repo must be OWNER/REPO');
  const workflow = values.workflow ?? DEFAULT_WORKFLOW;
  if (!/^(?:[\w.-]+\.ya?ml|\d+)$/.test(workflow)) throw new Error('--workflow must be a workflow filename (*.yml) or numeric ID');
  let concurrency = DEFAULT_LIMITS.concurrency;
  if (values.concurrency !== undefined) {
    if (!/^\d+$/.test(values.concurrency) || Number(values.concurrency) < 1 || Number(values.concurrency) > MAX_CONCURRENCY) {
      throw new Error(`--concurrency must be 1..${MAX_CONCURRENCY}`);
    }
    concurrency = Number(values.concurrency);
  }
  const mode = parseMode(values, positionals);
  const window = parseWindow(values);
  return {
    ...mode,
    ...window,
    workflow,
    concurrency,
    ...(values['no-progress'] ? {progress: false} : {}),
    ...(values.repo ? {repo: values.repo} : {}),
  };
}

function matchesFile(annotation, file) {
  const escaped = file.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  // Match file identities in the annotation path or title, not incidental stack frames.
  const token = new RegExp(`(?:^|[\\s/\\[\\]('"\\\\])${escaped}(?=$|[\\s:>\\])'"\\\\])`);
  return [annotation.path, annotation.title].some(value => typeof value === 'string' && token.test(value));
}

function createLimiter(limit) {
  let active = 0;
  const queue = [];
  const next = () => {
    if (active >= limit || !queue.length) return;
    active++;
    const {fn, resolve, reject} = queue.shift();
    Promise.resolve().then(fn).then(resolve, reject).finally(() => {
      active--;
      next();
    });
  };
  return fn => new Promise((resolve, reject) => {
    queue.push({fn, resolve, reject});
    next();
  });
}

async function runPool(items, concurrency, worker, shouldStop) {
  let index = 0;
  const count = Math.max(1, Math.min(concurrency, items.length || 1));
  await Promise.all(Array.from({length: count}, async () => {
    while (index < items.length && !shouldStop()) {
      const item = items[index++];
      await worker(item);
    }
  }));
}

function createApiClient({request, now, started, maxRequests, durationMs, concurrency, report}) {
  const limit = createLimiter(concurrency);
  let stopped = false;
  const problem = message => { report.complete = false; report.problems.push(message); };
  const isStopped = () => stopped;
  const checkBudget = () => {
    if (stopped || report.requests >= maxRequests || now() - started >= durationMs) {
      stopped = true;
      throw new Error('request or time limit reached');
    }
  };
  const get = endpoint => limit(async () => {
    checkBudget();
    report.requests++;
    const timeout = Math.max(1, Math.min(30000, durationMs - (now() - started)));
    let data;
    try {
      data = await request(endpoint, timeout);
    } catch (error) {
      if (error?.rateLimited) stopped = true;
      throw error;
    }
    if (now() - started >= durationMs) {
      stopped = true;
      throw new Error('time limit reached');
    }
    return data;
  });
  // Count-based lists intentionally select the newest N, not all total_count runs.
  const pages = async (endpoint, key, maxItems = Infinity) => {
    const rows = [];
    let total;
    for (let page = 1; rows.length < maxItems; page++) {
      const data = await get(`${endpoint}${endpoint.includes('?') ? '&' : '?'}per_page=100&page=${page}`);
      const batch = key ? data?.[key] : data;
      if (!Array.isArray(batch)) throw new Error(`invalid page: ${endpoint}`);
      if (key) {
        if (!Number.isSafeInteger(data.total_count) || data.total_count < 0 || (total !== undefined && total !== data.total_count)) {
          throw new Error(`unstable or missing total: ${endpoint}`);
        }
        total = data.total_count;
      }
      rows.push(...batch);
      if (key && rows.length >= Math.min(total, maxItems)) break;
      if (batch.length < 100) {
        if (key && rows.length < Math.min(total, maxItems)) throw new Error(`missing page: ${endpoint}`);
        break;
      }
    }
    return {rows: rows.slice(0, maxItems), total};
  };
  return {get, pages, problem, isStopped};
}

async function listWorkflowRuns(options, root, api) {
  const query = options.since ? `?created=${encodeURIComponent(`${options.since}..${options.until}`)}` : '';
  const listed = await api.pages(`${root}/actions/workflows/${options.workflow}/runs${query}`, 'workflow_runs', options.runs ?? 1000);
  if (options.since && listed.total >= 1000) api.problem('GitHub date-query result cap reached; use a smaller date range');
  const rows = listed.rows;
  if (new Set(rows.map(run => run.id)).size !== rows.length) api.problem('duplicate runs in listing; coverage may have shifted');
  return rows;
}

function checkPathFor(root, job) {
  // Do not follow arbitrary URLs supplied by remote data.
  const prefix = `https://api.github.com${root}/check-runs/`;
  if (typeof job.check_run_url !== 'string' || !job.check_run_url.startsWith(prefix) || !/^\d+$/.test(job.check_run_url.slice(prefix.length))) {
    throw new Error(`invalid check URL for job ${job.id}`);
  }
  return job.check_run_url.slice('https://api.github.com'.length);
}

function validateJob(source, attempt, job) {
  if (!positiveId(job?.id) || job.run_id !== source.id || !positiveId(job.run_attempt) || job.run_attempt > attempt || typeof job.name !== 'string') {
    throw new Error(`invalid job in attempt ${attempt}`);
  }
}

async function readAttemptJobs(root, source, attempt, api) {
  const metadata = attempt === source.run_attempt ? source : await api.get(`${root}/actions/runs/${source.id}/attempts/${attempt}`);
  if (metadata.id !== source.id || metadata.run_attempt !== attempt) throw new Error(`invalid attempt ${attempt}`);
  if (metadata.status !== 'completed') api.problem(`run ${source.id} attempt ${attempt} is not completed`);
  const {rows: jobs} = await api.pages(`${root}/actions/runs/${source.id}/attempts/${attempt}/jobs`, 'jobs');
  if (new Set(jobs.map(job => job?.id)).size !== jobs.length) api.problem(`duplicate jobs in run ${source.id} attempt ${attempt}`);
  return {metadata, jobs};
}

async function verifyRunStable(root, source, api) {
  const current = await api.get(`${root}/actions/runs/${source.id}`);
  if (current.run_attempt !== source.run_attempt || current.status !== source.status || current.updated_at !== source.updated_at) {
    api.problem(`run ${source.id} changed during collection; repeat the scan`);
  }
}

async function scanTestRun(source, {options, root, api, report, seenJobs}) {
  for (let attempt = 1; attempt <= source.run_attempt; attempt++) {
    const {jobs} = await readAttemptJobs(root, source, attempt, api);
    const pending = [];
    for (const job of jobs) {
      validateJob(source, attempt, job);
      const key = `${source.id}:${job.run_attempt}:${job.id}`;
      if (seenJobs.has(key)) continue;
      seenJobs.add(key);
      if (job.status !== 'completed') api.problem(`job ${job.id} is not completed`);
      pending.push({job, checkPath: checkPathFor(root, job)});
    }
    const settled = await Promise.allSettled(pending.map(async ({job, checkPath}) => {
      const check = await api.get(checkPath);
      const count = check?.output?.annotations_count;
      if (!Number.isSafeInteger(count) || count < 0) throw new Error(`missing annotation count for job ${job.id}`);
      if (!count) return;
      const {rows: annotations} = await api.pages(`${checkPath}/annotations`);
      if (annotations.length !== count) throw new Error(`incomplete annotations for job ${job.id}`);
      for (const annotation of annotations) {
        if (annotation?.annotation_level !== 'failure' || !matchesFile(annotation, options.testFile)) continue;
        report.failures.push({
          runId: source.id,
          attempt: job.run_attempt,
          jobId: job.id,
          job: job.name,
          url: `https://github.com/${options.repo}/actions/runs/${source.id}/job/${job.id}`,
          title: annotation.title ?? '',
          path: annotation.path ?? '',
          message: annotation.message ?? '',
        });
      }
    }));
    for (const outcome of settled) {
      if (outcome.status === 'rejected') {
        api.problem(`run ${source.id}: ${outcome.reason instanceof Error ? outcome.reason.message : String(outcome.reason)}`);
      }
    }
  }
  await verifyRunStable(root, source, api);
}

async function scanStepRun(source, {options, root, api, report, seenJobs, stepRegex}) {
  for (let attempt = 1; attempt <= source.run_attempt; attempt++) {
    const {jobs} = await readAttemptJobs(root, source, attempt, api);
    for (const job of jobs) {
      validateJob(source, attempt, job);
      const key = `${source.id}:${job.run_attempt}:${job.id}`;
      if (seenJobs.has(key)) continue;
      seenJobs.add(key);
      if (job.status !== 'completed') api.problem(`job ${job.id} is not completed`);
      for (const step of job.steps ?? []) {
        if (typeof step?.name !== 'string' || !FAILED_CONCLUSIONS.has(step.conclusion) || !stepRegex.test(step.name)) continue;
        report.failures.push({
          runId: source.id,
          attempt: job.run_attempt,
          jobId: job.id,
          job: job.name,
          step: step.name,
          conclusion: step.conclusion,
          url: `https://github.com/${options.repo}/actions/runs/${source.id}/job/${job.id}`,
        });
      }
    }
  }
  await verifyRunStable(root, source, api);
}

function summarizeFailedJobs(jobs, repo, runId) {
  const failedJobs = [];
  for (const job of jobs) {
    const failedSteps = (job.steps ?? [])
      .filter(step => typeof step?.name === 'string' && FAILED_CONCLUSIONS.has(step.conclusion))
      .map(step => ({name: step.name, conclusion: step.conclusion}));
    if (!FAILED_CONCLUSIONS.has(job.conclusion) && !failedSteps.length) continue;
    failedJobs.push({
      jobId: job.id,
      job: job.name,
      conclusion: job.conclusion ?? '',
      url: `https://github.com/${repo}/actions/runs/${runId}/job/${job.id}`,
      failedSteps,
    });
  }
  return failedJobs;
}

async function scanRerun(source, {options, root, api, report}) {
  if (source.status !== 'completed') api.problem(`run ${source.id} attempt ${source.run_attempt} is not completed`);
  const needsDetail = source.run_attempt > 1 || FAILED_CONCLUSIONS.has(source.conclusion);
  if (!needsDetail) return;
  const {metadata: attempt1, jobs} = await readAttemptJobs(root, source, 1, api);
  for (const job of jobs) {
    validateJob(source, 1, job);
    if (job.status !== 'completed') api.problem(`job ${job.id} is not completed`);
  }
  await verifyRunStable(root, source, api);
  const failedJobs = summarizeFailedJobs(jobs, options.repo, source.id);
  const attempt1Conclusion = attempt1.conclusion ?? '';
  const latestConclusion = source.conclusion ?? '';
  const attempt1Failed = FAILED_CONCLUSIONS.has(attempt1Conclusion) || failedJobs.length > 0;
  report.flaggedRuns.push({
    runId: source.id,
    attempts: source.run_attempt,
    attempt1Conclusion,
    latestConclusion,
    attempt1Failed,
    flakyRecovery: source.run_attempt > 1 && attempt1Failed && latestConclusion === 'success',
    url: `https://github.com/${options.repo}/actions/runs/${source.id}`,
    failedJobs,
  });
}

function createReport(options) {
  const mode = options.mode ?? 'test';
  const base = {
    repo: options.repo,
    workflow: options.workflow ?? DEFAULT_WORKFLOW,
    mode,
    selection: options.since ? {since: options.since, until: options.until} : {runs: options.runs},
    complete: true,
    runsScanned: 0,
    requests: 0,
    problems: [],
  };
  if (mode === 'reruns') {
    return {...base, rerunRuns: 0, attempt1Failures: 0, flakyRecoveries: 0, latestFailures: 0, flaggedRuns: []};
  }
  return {
    ...base,
    ...(mode === 'step' ? {stepPattern: options.stepPattern} : {testFile: options.testFile}),
    failingRuns: 0,
    failingAttempts: 0,
    failures: [],
  };
}

function finalizeReport(report) {
  if (report.mode === 'reruns') {
    report.flaggedRuns.sort((a, b) => b.runId - a.runId);
    report.rerunRuns = report.flaggedRuns.filter(row => row.attempts > 1).length;
    report.attempt1Failures = report.flaggedRuns.filter(row => row.attempt1Failed).length;
    report.flakyRecoveries = report.flaggedRuns.filter(row => row.flakyRecovery).length;
    report.latestFailures = report.flaggedRuns.filter(row => FAILED_CONCLUSIONS.has(row.latestConclusion)).length;
    return;
  }
  report.failures.sort((a, b) => b.runId - a.runId || a.attempt - b.attempt || a.jobId - b.jobId);
  report.failingRuns = new Set(report.failures.map(row => row.runId)).size;
  report.failingAttempts = new Set(report.failures.map(row => `${row.runId}:${row.attempt}`)).size;
}

async function scan(options, {
  request,
  now = Date.now,
  maxRequests = DEFAULT_LIMITS.maxRequests,
  durationMs = DEFAULT_LIMITS.durationMs,
  progress,
}) {
  const started = now();
  const normalized = {workflow: DEFAULT_WORKFLOW, mode: 'test', concurrency: DEFAULT_LIMITS.concurrency, ...options};
  const root = `/repos/${normalized.repo}`;
  const report = createReport(normalized);
  const api = createApiClient({request, now, started, maxRequests, durationMs, concurrency: normalized.concurrency, report});
  const emit = message => { if (typeof progress === 'function') progress(message); };
  emit(`Listing ${normalized.workflow} runs in ${normalized.repo}...`);
  let runs;
  try { runs = await listWorkflowRuns(normalized, root, api); }
  catch (error) { api.problem(`run listing: ${error.message}`); return report; }
  const seenRuns = new Set();
  const uniqueRuns = [];
  for (const source of runs) {
    if (!positiveId(source?.id) || !positiveId(source.run_attempt)) { api.problem('invalid run identity'); continue; }
    if (seenRuns.has(source.id)) continue;
    seenRuns.add(source.id);
    uniqueRuns.push(source);
  }
  emit(`Found ${uniqueRuns.length} run(s); scanning with concurrency ${normalized.concurrency}...`);
  const seenJobs = new Set();
  const stepRegex = normalized.mode === 'step' ? new RegExp(normalized.stepPattern) : null;
  const cadence = uniqueRuns.length <= 10 ? 1 : 5;
  let completed = 0;
  await runPool(uniqueRuns, normalized.concurrency, async source => {
    report.runsScanned++;
    try {
      const ctx = {options: normalized, root, api, report, seenJobs, stepRegex};
      if (normalized.mode === 'step') await scanStepRun(source, ctx);
      else if (normalized.mode === 'reruns') await scanRerun(source, ctx);
      else await scanTestRun(source, ctx);
    } catch (error) {
      api.problem(`run ${source.id}: ${error.message}`);
    } finally {
      completed++;
      if (completed === uniqueRuns.length || completed % cadence === 0) {
        const elapsed = Math.max(0, Math.round((now() - started) / 1000));
        emit(`Progress: ${completed}/${uniqueRuns.length} runs (${report.requests} API requests, ${elapsed}s)`);
      }
    }
  }, api.isStopped);
  finalizeReport(report);
  return report;
}

function formatStepReport(report) {
  return [
    `Observed failed/cancelled steps matching /${report.stepPattern}/: ${report.workflow} in ${report.repo}`,
    `Selection: ${JSON.stringify(report.selection)}`,
    `Coverage: ${report.complete ? 'complete' : 'INCOMPLETE'} (${report.requests} API requests)`,
    ...report.failures.map(row => `Run ${row.runId}, attempt ${row.attempt}, job ${row.jobId} (${row.job}) — step "${row.step}" [${row.conclusion}]\n${row.url}`),
    `${report.failingRuns} of ${report.runsScanned} runs scanned have matching failed/cancelled steps; ${report.failingAttempts} failing attempts; ${report.failures.length} matching steps.`,
    ...report.problems.map(message => `INCOMPLETE: ${message}`),
  ].join('\n');
}

function formatRerunsReport(report) {
  const rate = report.runsScanned ? `${((report.attempt1Failures / report.runsScanned) * 100).toFixed(1)}%` : '0.0%';
  const rows = report.flaggedRuns.map(row => {
    const jobs = row.failedJobs.length
      ? row.failedJobs.map(j => {
        const steps = j.failedSteps.length ? ` [steps: ${j.failedSteps.map(s => `${s.name} (${s.conclusion})`).join(', ')}]` : '';
        return `  job ${j.jobId} (${j.job}): ${j.conclusion || 'failed'}${steps}`;
      }).join('\n')
      : '  (no failed jobs recorded on attempt 1)';
    const tag = row.flakyRecovery ? ' [FLAKY RECOVERY]' : '';
    return `Run ${row.runId} (attempts: ${row.attempts}, attempt 1: ${row.attempt1Conclusion || 'unknown'} -> latest: ${row.latestConclusion || 'unknown'})${tag}\n${row.url}\n${jobs}`;
  });
  return [
    `Workflow rerun & attempt-1 failure summary: ${report.workflow} in ${report.repo}`,
    `Selection: ${JSON.stringify(report.selection)}`,
    `Coverage: ${report.complete ? 'complete' : 'INCOMPLETE'} (${report.requests} API requests)`,
    ...rows,
    `${report.runsScanned} runs scanned; ${report.rerunRuns} with run_attempt > 1; ${report.attempt1Failures} attempt-1 failures (${rate}); ${report.flakyRecoveries} flaky recoveries; ${report.latestFailures} latest-attempt failures.`,
    ...report.problems.map(message => `INCOMPLETE: ${message}`),
  ].join('\n');
}

function formatReport(report) {
  if (report.mode === 'step') return formatStepReport(report);
  if (report.mode === 'reruns') return formatRerunsReport(report);
  return [
    `Observed annotated failures: ${report.testFile} in ${report.repo}`,
    `Selection: ${JSON.stringify(report.selection)}`,
    `Coverage: ${report.complete ? 'complete' : 'INCOMPLETE'} (${report.requests} API requests)`,
    ...report.failures.map(row => `Run ${row.runId}, attempt ${row.attempt}, job ${row.jobId} (${row.job})\n${row.url}\n${row.title}\n${row.path}\n${row.message}`),
    `${report.failingRuns} of ${report.runsScanned} runs scanned have matching failure annotations; ${report.failingAttempts} failing attempts; ${report.failures.length} matching annotations.`,
    'No matching annotation does not prove that a test ran or passed. This is not a pass rate.',
    ...report.problems.map(message => `INCOMPLETE: ${message}`),
  ].join('\n');
}

function defaultGh(args, timeout = 30000) {
  return new Promise((resolve, reject) => {
    execFile('gh', args, {encoding: 'utf8', timeout, maxBuffer: 16 * 1024 * 1024}, (error, stdout, stderr) => {
      if (!error) return resolve(stdout);
      const rateLimited = /(?:rate limit|HTTP 429|secondary rate limit)/i.test(String(stderr ?? ''));
      const err = new Error(rateLimited ? 'GitHub API rate limit reached; lower --concurrency or narrow the range' : 'gh request failed');
      err.code = error.code;
      err.rateLimited = rateLimited;
      reject(err);
    });
  });
}

const USAGE = [
  'Usage:',
  '  node .github/scripts/count-test-ci-failures.cjs <test-file> [options]',
  '  node .github/scripts/count-test-ci-failures.cjs --step <regex> [options]',
  '  node .github/scripts/count-test-ci-failures.cjs --reruns [options]',
  '',
  'Options:',
  '  --workflow <file|id>   Workflow file or ID (default: ci.yml)',
  '  --repo OWNER/REPO      Target repository (default: current gh repo)',
  '  --runs N               Latest 1..1000 runs (default: 20)',
  '  --since <UTC> --until <UTC>  Inclusive creation window (YYYY-MM-DDTHH:mm:ssZ)',
  `  --concurrency N        Bounded concurrent API requests 1..${MAX_CONCURRENCY} (default: ${DEFAULT_LIMITS.concurrency})`,
  '  --no-progress          Suppress progress lines on stderr',
].join('\n');

async function main(argv, {gh = defaultGh, stdout = text => process.stdout.write(text), stderr = text => process.stderr.write(text)} = {}) {
  try {
    const options = parseArgs(argv);
    if (options.help) {
      stdout(`${USAGE}\n`);
      return 0;
    }
    options.repo ??= String(await gh(['repo', 'view', '--json', 'nameWithOwner', '--jq', '.nameWithOwner'])).trim();
    if (!/^[\w.-]+\/[\w.-]+$/.test(options.repo)) throw new Error('Cannot resolve OWNER/REPO');
    const progress = options.progress === false ? undefined : line => stderr(`${line}\n`);
    const report = await scan(options, {
      progress,
      request: async (endpoint, timeout) => {
        try { return JSON.parse(await gh(['api', '--method', 'GET', endpoint], timeout)); }
        catch (error) {
          if (error?.rateLimited) throw error;
          throw new Error('GitHub request unavailable or invalid JSON');
        }
      },
    });
    stdout(`${formatReport(report)}\n`);
    return report.complete ? 0 : 1;
  } catch (error) {
    // Do not print gh stderr: authentication diagnostics can contain private details.
    stderr(`CI failure scan failed: ${error instanceof SyntaxError ? 'invalid GitHub JSON' : error?.code && !error?.rateLimited ? 'gh request failed' : error.message}\n`);
    return 1;
  }
}

module.exports = {scan, parseArgs, formatReport, matchesFile, main, DEFAULT_LIMITS, MAX_CONCURRENCY};
if (require.main === module) main(process.argv.slice(2)).then(code => { process.exitCode = code; });
