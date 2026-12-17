'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { fixture, secondEntry, pastUnbuilt, SHA, BASE, HEAD, MAIN } = require('./merge-queue.testkit.cjs');
const { admissionFailure } = require('./merge-queue-admission.cjs');
test('request failures name the API route, error and HTTP status without credentials', async () => {
  const h = fixture();
  const diagnostics = {};
  const { mergeQueueAdmission } = require('./merge-queue-admission.cjs');
  const github = { request: async () => {
    throw Object.assign(new Error('Resource not accessible by integration\nAuthorization: Bearer private-value'), {
      name: 'HttpError', status: 403, request: { headers: { authorization: 'private-header' } },
    });
  } };
  await assert.rejects(() => mergeQueueAdmission({ github, owner: 'o', repo: 'r', group: h.s.group, diagnostics }), error => {
    const diagnostic = admissionFailure(error, diagnostics);
    assert.match(diagnostic, /GET \/repos\/\{owner\}\/\{repo\}\/rules\/branches\/\{branch\}/);
    assert.match(diagnostic, /HttpError/);
    assert.match(diagnostic, /403/);
    assert.match(diagnostic, /Resource not accessible by integration/);
    assert.doesNotMatch(diagnostic, /private-value|private-header/);
    assert.deepEqual(diagnostics.api, { route: 'GET /repos/{owner}/{repo}/rules/branches/{branch}', status: 403 });
    assert.equal(diagnostics.check, 'queue rules');
    return true;
  });
});
test('GraphQL failures report the API error instead of only incomplete evidence', async () => {
  const h = fixture();
  const { mergeQueueAdmission } = require('./merge-queue-admission.cjs');
  const github = { request: async (route, args) => route === 'POST /graphql'
    ? { data: { errors: [{ message: 'Resource not accessible by integration' }] } }
    : h.github.request(route, args) };
  await assert.rejects(() => mergeQueueAdmission({ github, owner: 'o', repo: 'r', group: h.s.group }),
    /POST \/graphql.*Resource not accessible by integration/);
});
test('admission diagnostics redact signed URLs and prevent workflow command injection', () => {
  const diagnostic = admissionFailure(new Error('Request failed https://user:private@example.test/path?signature=private\n::error::injected'));
  assert.match(diagnostic, /example.test\/path/);
  assert.doesNotMatch(diagnostic, /private|::error::/);
});
for (const event of ['pull_request', 'pull_request_target']) {
  for (const fork of [false, true]) test(`valid native head admitted (event=${event}, fork=${fork})`, async () => {
    const h = fixture(fork);
    h.s.run.event = event;
    assert.equal((await h.run()).pullNumber, 7);
  });
}
test('fork pull_request run with empty pull_requests association is admitted, while same-repo empty association fails', async () => {
  const fork = fixture(true);
  fork.s.run.event = 'pull_request';
  fork.s.run.pull_requests = [];
  assert.equal((await fork.run()).pullNumber, 7);

  const forkWrong = fixture(true);
  forkWrong.s.run.event = 'pull_request';
  forkWrong.s.run.pull_requests = [{ number: 8, head: { sha: HEAD }, base: { ref: 'main' } }];
  await assert.rejects(forkWrong.run);

  const sameRepo = fixture(false);
  sameRepo.s.run.event = 'pull_request';
  sameRepo.s.run.pull_requests = [];
  await assert.rejects(sameRepo.run);
});
for (const [label, mutate] of Object.entries({
  'build concurrency 2': s => { s.rules[0].parameters.max_entries_to_build = 2; },
  'entry 1 with an entry behind': s => { s.entries = [s.entry, { ...s.entry, id: 'next', position: 2, headCommit: { oid: MAIN }, baseCommit: { oid: SHA } }]; },
  'entry 2 built on entry 1': secondEntry,
  'entry 2 at build concurrency 2': s => { secondEntry(s); s.rules[0].parameters.max_entries_to_build = 2; },
  // hearsay-tools/squawk#4370: GitHub built hearsay-tools/squawk#3452 on hearsay-tools/squawk#3451 past a conflicted hearsay-tools/squawk#3437 with no head commit.
  'entry 3 built on entry 1 past an unbuilt entry 2': s => { pastUnbuilt(s); s.rules[0].parameters.max_entries_to_build = 2; },
  'entry 2 behind an unbuilt entry 1': s => { pastUnbuilt(s); s.entries = [{ ...s.unbuilt, position: 1 }, { ...s.entry, position: 2 }]; },
})) test(`admission accepts: ${label}`, async () => {
  const h = fixture(); mutate(h.s); assert.equal((await h.run()).pullNumber, 7);
});
test('entry 2 that moves to position 1 before the final reread is admitted', async () => {
  const h = fixture(); secondEntry(h.s); let reads = 0;
  h.s.onRead = (route, args) => {
    if (route === 'POST /graphql' && args.query.includes('mergeQueue(') && ++reads === 2) {
      h.s.entries = [h.s.entry]; h.s.entry.position = 1;
    }
  };
  // Entry 1 merged between the reads: entry 2 is now first, and its base is main.
  assert.equal((await h.run()).pullNumber, 7); assert.equal(reads, 2);
});
test('entry 3 past an unbuilt entry is admitted when the entries ahead leave before the final reread', async () => {
  const h = fixture(); pastUnbuilt(h.s); let reads = 0;
  h.s.onRead = (route, args) => {
    if (route === 'POST /graphql' && args.query.includes('mergeQueue(') && ++reads === 2) {
      h.s.entries = [h.s.entry]; h.s.entry.position = 1;
    }
  };
  // Entry 1 merged and the conflicted entry 2 left in the same second, as on 2026-11-12.
  assert.equal((await h.run()).pullNumber, 7); assert.equal(reads, 2);
});
test('admission evidence names each entry ahead with its state', async () => {
  const h = fixture(); pastUnbuilt(h.s); h.s.unbuilt.state = 'UNMERGEABLE'; h.s.first.headCommit.oid = MAIN;
  const diagnostics = {}; const { mergeQueueAdmission } = require('./merge-queue-admission.cjs');
  await assert.rejects(() => mergeQueueAdmission({ github: h.github, owner: 'o', repo: 'r', group: h.s.group, diagnostics }), /does not match group/);
  assert.deepEqual(diagnostics.observedEntries.map(e => [e.pullNumber, e.position, e.head, e.state]),
    [[6, 1, MAIN, null], [5, 2, null, 'UNMERGEABLE'], [7, 3, SHA, null]]);
});
for (const [label, mutate] of Object.entries({
  'missing entry': s => { s.entries = []; },
  'duplicate entry': s => { s.entries = [s.entry, s.entry]; },
  'wrong combined SHA': s => { s.entry.headCommit.oid = HEAD; },
  'wrong base': s => { s.entry.baseCommit.oid = HEAD; },
  'second entry without a first': s => { s.entry.position = 2; },
  'third position': s => { secondEntry(s); s.entry.position = 3; },
  'second entry not built on the first': s => { secondEntry(s); s.first.headCommit.oid = MAIN; },
  'second entry beside two firsts': s => { secondEntry(s); s.entries = [s.first, { ...s.first, id: 'other' }, s.entry]; },
  'nearest built entry ahead is not the group base': s => { pastUnbuilt(s); s.first.headCommit.oid = MAIN; },
  'more built entries ahead than two builds allow': s => { pastUnbuilt(s); s.rules[0].parameters.max_entries_to_build = 2;
    s.unbuilt.headCommit = { oid: BASE }; s.first.headCommit.oid = MAIN; },
  'a position ahead is missing': s => { pastUnbuilt(s); s.entries = [s.first, s.entry]; },
  'an entry ahead reports no headCommit field': s => { pastUnbuilt(s); delete s.unbuilt.headCommit; },
  'stale group': s => { secondEntry(s); s.entry.headCommit.oid = HEAD; },
  'changed PR head': s => { s.pr.head.sha = SHA; },
  'closed': s => { s.pr.state = 'closed'; },
  'wrong target': s => { s.pr.base.ref = 'release'; },
  'build concurrency 3': s => { s.rules[0].parameters.max_entries_to_build = 3; },
  'build concurrency 0': s => { s.rules[0].parameters.max_entries_to_build = 0; },
  'multi merge': s => { s.rules[0].parameters.max_entries_to_merge = 2; },
  'missing rule': s => { s.rules = []; },
  'foreign Actions integration': s => { s.rules[1].parameters.required_status_checks[0].integration_id = 2; },
  'thread protection disabled': s => { s.rules[2].parameters.required_review_thread_resolution = false; },
  'unresolved thread': s => { s.threads = [{ id: 't', isResolved: false }]; },
  'dispatch run': s => { s.run.event = 'workflow_dispatch'; },
  'foreign workflow': s => { s.run.workflow_id = 4; },
  'foreign repository': s => { s.run.repository.full_name = 'evil/r'; },
  'foreign head': s => { s.run.head_repository.full_name = 'evil/r'; },
  'wrong attribution': s => { s.run.pull_requests[0].number = 8; },
  'newer failed run': s => { s.runs = [s.run, { ...s.run, id: 21, conclusion: 'failure' }]; },
  'pending native run': s => { s.run.status = 'in_progress'; },
  'missing verify job': s => { s.jobs.pop(); },
  'duplicate verify job': s => { s.jobs.push({ ...s.jobs[0], id: 3 }); },
  'API failure': s => { s.fail = true; },
})) test(`admission fails closed: ${label}`, async () => {
  const h = fixture(); mutate(h.s); await assert.rejects(h.run);
});
test('a later paginated unresolved thread blocks admission', async () => {
  const h = fixture(); h.s.nextThreads = true;
  h.s.onRead = (route, args) => { if (args.variables?.cursor) h.s.threads = [{ id: 'later', isResolved: false }]; };
  await assert.rejects(h.run, /Unresolved/);
});
for (const target of ['queue', 'head', 'attempt']) test(`final reread rejects moving ${target}`, async () => {
  const h = fixture(); let reads = 0;
  h.s.onRead = route => {
    const match = target === 'queue' ? route === 'POST /graphql' : target === 'head' ? route.endsWith('/pulls/{pull_number}') : route.endsWith('/runs/{run_id}');
    if (match && ++reads === 2) {
      if (target === 'queue') h.s.entry.id = 'new';
      if (target === 'head') h.s.pr.head.sha = SHA;
      if (target === 'attempt') h.s.run.run_attempt++;
    }
  };
  await assert.rejects(h.run);
});

test('final admission keeps rejecting an in-progress workflow even when required gates passed', async () => {
  const h = fixture(); h.s.run.status = 'in_progress'; h.s.run.conclusion = null;
  await assert.rejects(h.run, /has not completed/);
});

// hearsay-tools/squawk#4363: a failed job outside the required check, such as a
// rate-limited `Prepare PR snapshot archives`, removed PRs whose VERIFY passed.
test('a failed optional job beside a passed verify job is admitted', async () => {
  const h = fixture(); h.s.run.conclusion = 'failure';
  h.s.jobs.push({ id: 2, name: 'Prepare PR snapshot archives', status: 'completed', conclusion: 'failure' });
  assert.equal((await h.run()).pullNumber, 7);
});
for (const conclusion of ['cancelled', 'timed_out', 'action_required', 'skipped', null]) {
  test(`a completed native run concluded ${conclusion} blocks admission even with a passed verify job`, async () => {
    const h = fixture(); h.s.run.conclusion = conclusion;
    await assert.rejects(h.run, /has not completed/);
  });
}
test('a failed native run whose verify job failed blocks admission', async () => {
  const h = fixture(); h.s.run.conclusion = 'failure'; h.s.jobs[0].conclusion = 'failure';
  await assert.rejects(h.run, /Native CI gate missing/);
});

test('an outdated unresolved thread blocks admission', async () => {
  const h = fixture(); h.s.threads = [{ id: 'open', isResolved: false, isOutdated: true }];
  await assert.rejects(h.run, /Unresolved review threads/);
});
test('a skipped native verify job blocks admission', async () => {
  const h = fixture(); h.s.jobs[0].conclusion = 'skipped';
  await assert.rejects(h.run, /Native CI gate missing/);
});
test('queue refuses a draft', async () => {
  const h = fixture(); h.s.pr.draft = true;
  await assert.rejects(h.run, /PR head is no longer eligible/);
});

// hearsay-tools/squawk#3359: one transient GitHub answer dropped a green PR from the queue.
const httpError = (status, message, headers = {}) => Object.assign(new Error(message), { name: 'HttpError', status, response: { headers } });
function failFirst(h, matches, error) {
  const original = h.github.request; let failed = 0;
  const github = { request: async (route, args) => {
    if (matches(route, args) && failed++ === 0) { h.s.calls.push(route); throw error; }
    return original(route, args);
  } };
  const sleeps = [];
  const run = () => mergeQueueAdmission({ github, owner: 'o', repo: 'r', group: h.s.group, sleep: async ms => { sleeps.push(ms); } });
  return { run, sleeps };
}
const { mergeQueueAdmission } = require('./merge-queue-admission.cjs');
for (const [label, matches] of Object.entries({
  rules: route => route.endsWith('/rules/branches/{branch}'),
  'queue GraphQL': (route, args) => args.query?.includes('mergeQueue('),
  'run jobs': route => route.endsWith('/runs/{run_id}/jobs'),
  'review threads': (route, args) => args.query?.includes('reviewThreads'),
})) test(`one transient 500 on the ${label} read is retried and admits`, async () => {
  const h = fixture();
  const { run, sleeps } = failFirst(h, matches, httpError(500, 'The operation was aborted due to timeout'));
  assert.equal((await run()).pullNumber, 7);
  assert.deepEqual(sleeps, [1000]);
});
test('a secondary rate limit waits for its retry-after, then admits', async () => {
  const h = fixture();
  const { run, sleeps } = failFirst(h, route => route.endsWith('/pulls/{pull_number}'),
    httpError(403, 'You have exceeded a secondary rate limit', { 'retry-after': '2' }));
  assert.equal((await run()).pullNumber, 7);
  assert.deepEqual(sleeps, [2000]);
});
test('a real refusal fails at once, and a lasting 5xx fails after three attempts', async () => {
  for (const [error, attempts] of [[httpError(403, 'Resource not accessible by integration'), 1], [httpError(404, 'Not Found'), 1], [httpError(502, 'Bad Gateway'), 3]]) {
    const calls = []; const sleeps = [];
    const github = { request: async route => { calls.push(route); throw error; } };
    await assert.rejects(() => mergeQueueAdmission({ github, owner: 'o', repo: 'r', group: fixture().s.group, sleep: async ms => { sleeps.push(ms); } }),
      new RegExp(error.message));
    assert.equal(calls.length, attempts, error.message);
    assert.deepEqual(sleeps, [1000, 2000].slice(0, attempts - 1));
  }
});
test('a retry wait that would pass the deadline fails instead', async () => {
  const h = fixture(); let clock = 0;
  const github = { request: async () => { clock = 119500; throw httpError(500, 'Server Error'); } };
  await assert.rejects(() => mergeQueueAdmission({ github, owner: 'o', repo: 'r', group: h.s.group, now: () => clock,
    sleep: async () => assert.fail('no wait past the deadline') }), /Server Error/);
});
test('a PR turned draft during admission is refused by the final PR read', async () => {
  const h = fixture(); let reads = 0;
  h.s.onRead = route => { if (route.endsWith('/pulls/{pull_number}') && ++reads === 2) h.s.pr.draft = true; };
  await assert.rejects(h.run, /Queue or PR changed/);
});
test('one admission reads each record once, apart from the race re-reads', async () => {
  const h = fixture(); await h.run();
  // rules, queue, PR, workflow, runs (pull_request + pull_request_target), run, jobs, threads; final run, runs (2 events), queue, PR.
  assert.equal(h.s.calls.length, 14);
  assert.equal(h.s.calls.filter(route => route.endsWith('/rules/branches/{branch}')).length, 1);
  assert.equal(h.s.calls.filter(route => route.endsWith('/workflows/{workflow_id}/runs')).length, 4);
});
test('the thread read shares the admission deadline, so no retry wait passes it', async () => {
  const h = fixture(); let clock = 0; const sleeps = [];
  const original = h.github.request; let failed = false;
  const github = { request: async (route, args) => {
    // The thread read starts 100 s into the 120 s admission budget.
    if (args.query?.includes('reviewThreads') && !failed) {
      failed = true; clock = 100000;
      throw httpError(403, 'You have exceeded a secondary rate limit', { 'retry-after': '30' });
    }
    return original(route, args);
  } };
  await assert.rejects(() => mergeQueueAdmission({ github, owner: 'o', repo: 'r', group: h.s.group, now: () => clock,
    sleep: async ms => { sleeps.push(ms); } }), /secondary rate limit/);
  assert.deepEqual(sleeps, []);
});

test('auto-merge PRs must qualify at queue admission, while unlabeled PRs skip the check', async () => {
  const checked = [];
  const h1 = fixture();
  h1.s.pr.title = 'fix: small change';
  h1.s.pr.body = '## Merge danger & rollback\n\n- **Tier:** Composes — isolated.\n';
  h1.s.pr.labels = [{ name: 'auto-merge' }];
  const admitted = await mergeQueueAdmission({
    github: h1.github, owner: 'o', repo: 'r', group: h1.s.group, sdlcTools: '/pinned/sdlc-tools',
    checkAutoMerge: args => { checked.push(args); return { checked: true, qualifies: true }; },
  });
  assert.equal(admitted.pullNumber, 7);
  assert.equal(checked.length, 1);
  assert.equal(checked[0].base, BASE);
  assert.equal(checked[0].head, SHA);
  assert.equal(checked[0].pr.title, 'fix: small change');
  assert.equal(checked[0].sdlcTools, '/pinned/sdlc-tools');

  const h2 = fixture();
  h2.s.pr.title = 'feat: too large';
  h2.s.pr.labels = [{ name: 'auto-merge' }];
  const diagnostics = {};
  await assert.rejects(
    () => mergeQueueAdmission({
      github: h2.github, owner: 'o', repo: 'r', group: h2.s.group, diagnostics,
      checkAutoMerge: () => { throw new Error('Auto-merge PR does not qualify:\nDOES NOT QUALIFY\n- changes 16 files (limit 10)'); },
    }),
    /changes 16 files \(limit 10\)/,
  );
  assert.equal(diagnostics.check, 'auto-merge qualification');

  const h3 = fixture();
  h3.s.pr.title = 'feat: unlabeled PR';
  h3.s.pr.labels = [{ name: 'area-ci' }];
  await mergeQueueAdmission({
    github: h3.github, owner: 'o', repo: 'r', group: h3.s.group,
    checkAutoMerge: () => assert.fail('unlabeled PR must not run auto-merge check'),
  });
});

test('a mid-admission auto-merge label, title or body change is rejected by the final PR reread', async () => {
  for (const [initialLabels, mutateSecondRead] of [
    [[], pr => { pr.labels = [{ name: 'auto-merge' }]; }],
    [[{ name: 'auto-merge' }], pr => { pr.title = 'feat: changed title'; }],
    [[{ name: 'auto-merge' }], pr => { pr.body = '## Summary\n\nRemoved risk tier.\n'; }],
  ]) {
    const h = fixture();
    h.s.pr.title = 'fix: original title';
    h.s.pr.body = '## Merge danger & rollback\n\n- **Tier:** Composes — isolated.\n';
    h.s.pr.labels = initialLabels;
    let reads = 0;
    h.s.onRead = route => {
      if (route.endsWith('/pulls/{pull_number}') && ++reads === 2) mutateSecondRead(h.s.pr);
    };
    await assert.rejects(
      () => mergeQueueAdmission({
        github: h.github, owner: 'o', repo: 'r', group: h.s.group,
        checkAutoMerge: () => ({ checked: true, qualifies: true }),
      }),
      /Queue or PR changed/,
    );
  }
});
