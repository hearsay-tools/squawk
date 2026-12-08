import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { hasBuiltMirror, parseOptions, readinessExpression, USAGE } from '../.ai/scripts/cockpit-audit-screenshots/capture.mjs';
import {
  buildApiRuns,
  buildParentConversation,
  buildParentTranscript,
  buildReviewTranscript,
  buildWaitingTranscript,
  buildWebRuns,
  buildWebWaitingTranscript,
  buildWorkerTranscript,
  createAuditRepos,
  createReviewWorktree,
  readWorktreeDiffStat,
  WAITING_ASK_SEQ,
  WEB_WAITING_ASK_SEQ,
} from '../.ai/scripts/cockpit-audit-screenshots/fixture.mjs';
import { buildManifest, filterShots, PAGE_GROUPS, RUN_IDS, SHOTS, VIEWPORTS } from '../.ai/scripts/cockpit-audit-screenshots/manifest.mjs';
import { MOCK_ISSUES, MOCK_PRS, MOCK_REPO, writeMockBins } from '../.ai/scripts/cockpit-audit-screenshots/mock-bins.mjs';

function scratch(t, prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' }).trim();

test('SHOTS preserves baseline slots 01-43 and expands mobile across every page group', () => {
  assert.equal(SHOTS.length, 73);
  const files = SHOTS.map((s) => s.file);
  assert.equal(new Set(files).size, SHOTS.length, 'every screenshot filename is unique');

  // Verify key historical baseline slots remain unchanged for cross-commit diffs.
  assert.equal(SHOTS[0].file, 'screenshots/01-tasks-overview-dark.png');
  assert.equal(SHOTS[31].file, 'screenshots/32-not-found-dark.png');
  assert.equal(SHOTS[32].file, 'screenshots/33-tasks-overview-light.png');
  assert.equal(SHOTS[37].file, 'screenshots/38-settings-global-agents-light.png');
  assert.equal(SHOTS[38].file, 'screenshots/39-tasks-overview-mobile.png');
  assert.equal(SHOTS[42].file, 'screenshots/43-settings-global-appearance-mobile.png');
  assert.equal(SHOTS[70].file, 'screenshots/71-task-thread-messages-dark.png');
  assert.equal(SHOTS[71].file, 'screenshots/72-task-thread-messages-light.png');
  assert.equal(SHOTS[72].file, 'screenshots/73-task-thread-messages-mobile.png');

  const mobileShots = SHOTS.filter((s) => s.viewportKey === 'mobile');
  assert.equal(mobileShots.length, 33);
  const mobileGroups = new Set(mobileShots.map((s) => s.pageGroup));
  for (const group of PAGE_GROUPS) {
    assert.ok(mobileGroups.has(group), `mobile set covers page group: ${group}`);
  }
  assert.ok(mobileShots.some((s) => s.theme === 'light'), 'mobile set includes light theme parity');
  assert.ok(mobileShots.some((s) => s.route.endsWith('/question')), 'mobile set includes task Question tab');
  assert.ok(mobileShots.some((s) => s.route.endsWith('/overview') && s.route.includes('/tasks/')), 'mobile set includes task Overview tab');
});

test('filterShots and buildManifest filter and summarize deterministically', () => {
  const mobileDark = filterShots(SHOTS, { viewport: 'mobile', theme: 'dark' });
  assert.equal(mobileDark.length, 31);
  assert.ok(mobileDark.every((s) => s.viewport === VIEWPORTS.mobile.label && s.theme === 'dark'));

  const onlyGit = filterShots(SHOTS, { only: ['git-branches'] });
  assert.deepEqual(onlyGit.map((s) => s.id), ['12-git-branches-dark', '53-git-branches-mobile']);

  const manifest = buildManifest({
    generatedAt: '2026-12-04T09:00:00.000Z',
    commit: '8a4011a12',
    entries: onlyGit.map((s) => ({ ...s, bytes: 12345 })),
  });
  assert.equal(manifest.count, 2);
  assert.equal(manifest.desktopCount, 1);
  assert.equal(manifest.mobileCount, 1);
  assert.equal(manifest.screenshots[0].bytes, 12345);
});

test('parseOptions validates flags and rejects invalid filters', () => {
  const parsed = parseOptions(['--viewport', 'mobile', '--skip-build', '--out', 'tmp-out'], '/repo');
  assert.equal(parsed.out, '/repo/tmp-out');
  assert.equal(parsed.skipBuild, true);
  assert.equal(parsed.shots.length, 33);

  assert.throws(() => parseOptions(['--viewport', 'tablet']), /unknown viewport/);
  assert.throws(() => parseOptions(['--theme', 'sepia']), /unknown theme/);
  assert.throws(() => parseOptions(['--group', 'bogus']), /unknown group/);
  assert.throws(() => parseOptions(['--only', 'nonexistent-shot-xyz']), /no screenshots matched/);
  assert.match(USAGE, /--skip-build/);
  assert.equal(hasBuiltMirror('/does/not/exist'), false);
});

test('readinessExpression adds route-specific guards and blocks all Loading placeholders', () => {
  const ghShot = SHOTS.find((s) => s.id === '15-github-dark');
  assert.match(readinessExpression(ghShot), /gh-row/);
  const wfShot = SHOTS.find((s) => s.id === '19-workflows-dark');
  assert.match(readinessExpression(wfShot), /feature-delivery/);
  const rptShot = SHOTS.find((s) => s.id === '20-reports-dark');
  assert.match(readinessExpression(rptShot), /Refresh Token Grace Window Audit/);
  const skillsShot = SHOTS.find((s) => s.id === '18-skills-dark');
  assert.match(readinessExpression(skillsShot), /api-contract-review/);
  const changesShot = SHOTS.find((s) => s.id === '06-task-changes-dark');
  assert.match(readinessExpression(changesShot), /token-rotation\.ts/);
  const commitsShot = SHOTS.find((s) => s.id === '08-task-commits-dark');
  assert.match(readinessExpression(commitsShot), /grace window/);
  const questionShot = SHOTS.find((s) => s.id === '46-task-question-mobile');
  assert.match(readinessExpression(questionShot), /pathname\.endsWith\("\/question"\)/);
  const taskActivityShot = SHOTS.find((s) => s.id === '47-task-activity-mobile');
  assert.match(readinessExpression(taskActivityShot), /Webhook drift/);
  const taskMessagesShot = SHOTS.find((s) => s.id === '71-task-thread-messages-dark');
  assert.match(readinessExpression(taskMessagesShot), /Added drift boundary tests in webhook-handler\.test\.ts/);
  const loadingGuard = /\bLoading(?:\s+[a-z][a-z\s]{0,30})?(?:\u2026|\.\.\.)/i;
  assert.equal(loadingGuard.test('Loading changes\u2026'), true);
  assert.equal(loadingGuard.test('Loading commits\u2026'), true);
  assert.equal(loadingGuard.test('Loading skills\u2026'), true);
});

test('writeMockBins produces working gh and claude stubs', (t) => {
  const work = scratch(t, 'cez-audit-bins-');
  const { ghPath, claudePath } = writeMockBins(work);

  const repoOut = execFileSync(ghPath, ['repo', 'view', '--json', 'nameWithOwner', '--jq', '.nameWithOwner'], { encoding: 'utf8' }).trim();
  assert.equal(repoOut, MOCK_REPO);

  const issuesGraphql = JSON.parse(execFileSync(ghPath, ['api', 'graphql', '-f', 'query=query { repository { issues(first: 10) { nodes { number } } } }'], { encoding: 'utf8' }));
  assert.equal(issuesGraphql.data.repository.issues.totalCount, MOCK_ISSUES.length);

  const prsGraphql = JSON.parse(execFileSync(ghPath, ['api', 'graphql', '-f', 'query=query { repository { pullRequests(first: 10) { nodes { number } } } }'], { encoding: 'utf8' }));
  assert.equal(prsGraphql.data.repository.pullRequests.totalCount, MOCK_PRS.length);

  const comments = JSON.parse(execFileSync(ghPath, ['api', 'repos/acme-corp/acme-api/issues/1/comments', '--paginate'], { encoding: 'utf8' }));
  assert.equal(comments.length, 3);

  const claudeVersion = execFileSync(claudePath, ['--version'], { encoding: 'utf8' }).trim();
  assert.match(claudeVersion, /Claude Code/);

  const skillsReply = JSON.parse(execFileSync(claudePath, ['--print', '--input-format', 'stream-json', '--output-format', 'stream-json'], {
    input: `${JSON.stringify({ type: 'control_request', request_id: 'skills', request: { subtype: 'get_skills_dialog' } })}\n`,
    encoding: 'utf8',
  }).trim());
  assert.equal(skillsReply.type, 'control_response');
  assert.equal(skillsReply.response.subtype, 'success');
  assert.equal(skillsReply.response.request_id, 'skills');
  assert.ok(skillsReply.response.response.skills.some((s) => s.name === 'api-contract-review' && s.source === 'project'));
});

test('writeMockBins stubs run under an ES module package root (hearsay-tools/squawk#5078)', (t) => {
  const root = scratch(t, 'cez-audit-bins-esm-');
  writeFileSync(join(root, 'package.json'), '{"type":"module"}\n');
  const { ghPath, claudePath } = writeMockBins(join(root, 'work'));
  assert.match(execFileSync(claudePath, ['--version'], { encoding: 'utf8' }), /Claude Code/);
  const skillsReply = JSON.parse(execFileSync(claudePath, ['--print', '--input-format', 'stream-json', '--output-format', 'stream-json'], {
    input: `${JSON.stringify({ type: 'control_request', request_id: 'skills', request: { subtype: 'get_skills_dialog' } })}\n`,
    encoding: 'utf8',
  }).trim());
  assert.equal(skillsReply.response.request_id, 'skills');
  assert.equal(execFileSync(ghPath, ['repo', 'view', '--json', 'nameWithOwner', '--jq', '.nameWithOwner'], { encoding: 'utf8' }).trim(), MOCK_REPO);
});

test('createAuditRepos builds acme-api with branches, worktree commits, and uncommitted changes', (t) => {
  const work = scratch(t, 'cez-audit-repos-');
  const env = {
    ...process.env,
    GIT_CONFIG_GLOBAL: join(work, 'gitconfig'),
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_AUTHOR_NAME: 'Audit Test',
    GIT_AUTHOR_EMAIL: 'audit@acme.invalid',
    GIT_COMMITTER_NAME: 'Audit Test',
    GIT_COMMITTER_EMAIL: 'audit@acme.invalid',
  };
  const repos = createAuditRepos({ root: work, env });
  const reviewWorktree = createReviewWorktree({
    acmeApi: repos.acmeApi,
    dataDir: join(repos.acmeApi, '.ai/squawk'),
    env,
  });

  assert.ok(existsSync(join(repos.acmeApi, '.agents/skills/api-contract-review/SKILL.md')));
  assert.ok(existsSync(join(repos.acmeApi, '.ai/squawk/workflows/feature-delivery.yaml')));
  assert.ok(existsSync(join(reviewWorktree, 'src/auth/token-rotation.ts')));

  const branches = git(repos.acmeApi, 'branch', '--format=%(refname:short)').split('\n');
  assert.ok(branches.includes('main'));
  assert.ok(branches.includes('feat/oauth-pkce'));
  assert.ok(branches.includes(`cez/${RUN_IDS.review.slice(0, 8)}`));

  const status = git(repos.acmeApi, 'status', '--short', '-uall');
  assert.match(status, /src\/health\.ts/);
  assert.match(status, /docs\/release-notes\.md/);

  const worktreeCommits = git(reviewWorktree, 'rev-list', '--count', 'main..HEAD');
  assert.equal(worktreeCommits, '2');

  // The review footer diffStat must equal the Changes API totals: numstat from merge-base(main, HEAD).
  const numstat = git(reviewWorktree, 'diff', '--numstat', '-M', repos.baseSha).split('\n').filter(Boolean);
  const expected = { adds: 0, dels: 0, files: numstat.length };
  for (const row of numstat) {
    const [adds, dels] = row.split('\t');
    expected.adds += Number(adds);
    expected.dels += Number(dels);
  }
  assert.equal(expected.files, 2);
  const reviewDiffStat = readWorktreeDiffStat(reviewWorktree, env, 'main');
  assert.deepEqual(reviewDiffStat, expected);
  const review = buildApiRuns({ acmeApi: repos.acmeApi, baseSha: repos.baseSha, reviewWorktree, reviewDiffStat, now: Date.now() })
    .find((r) => r.id === RUN_IDS.review);
  assert.deepEqual(review.diffStat, expected);
});

test('seeded runs carry aligned askSeq events and valid root/worker delegation shapes', () => {
  const now = Date.parse('2026-12-04T09:00:00Z');
  const baseSha = 'a'.repeat(40);
  const apiRuns = buildApiRuns({ acmeApi: '/tmp/acme-api', baseSha, reviewWorktree: '/tmp/wt', reviewDiffStat: { adds: 1, dels: 0, files: 1 }, now });
  const webRuns = buildWebRuns(now);

  const waiting = apiRuns.find((r) => r.id === RUN_IDS.waiting);
  const waitingTranscript = buildWaitingTranscript(now);
  assert.equal(waiting.waits[0].askSeq, WAITING_ASK_SEQ);
  assert.equal(waitingTranscript[WAITING_ASK_SEQ].type, 'ask.requested');

  const webWaiting = webRuns.find((r) => r.id === RUN_IDS.webWaiting);
  const webTranscript = buildWebWaitingTranscript(now);
  assert.equal(webWaiting.waits[0].askSeq, WEB_WAITING_ASK_SEQ);
  assert.equal(webTranscript[WEB_WAITING_ASK_SEQ].type, 'ask.requested');

  const parent = apiRuns.find((r) => r.id === RUN_IDS.parent);
  assert.equal(parent.delegation.role, 'root');
  assert.ok(Array.isArray(parent.delegation.permissions));
  assert.equal(parent.delegation.receipts[0].workerId, RUN_IDS.worker);
  assert.equal(parent.delegation.conversation.messages.length, 4);
  assert.equal(parent.delegation.conversation.outcomes.length, 1);
  assert.equal(parent.delegation.conversation.outcomes[0].status, 'replied');
  assert.equal('workerIds' in parent.delegation, false);

  const parentConversation = buildParentConversation(now);
  const createdTimes = parentConversation.messages.map((m) => Date.parse(m.createdAt));
  for (let i = 1; i < createdTimes.length; i++) {
    assert.ok(createdTimes[i] > createdTimes[i - 1], 'parent conversation messages stay in chronological order');
  }

  const parentTranscript = buildParentTranscript(now);
  const consumedParentEvents = parentTranscript.filter((e) => e.type === 'conversation-message' && e.delivery === 'consumed');
  assert.equal(consumedParentEvents.length, parentConversation.messages.length);
  assert.ok(consumedParentEvents.every((e) => e.projectionId === `conversation-message:${e.message.id}:consumed`));
  assert.ok(consumedParentEvents.some((e) => e.message.senderRunId === RUN_IDS.parent && e.message.recipientRunId === RUN_IDS.worker && e.message.kind === 'request'));
  assert.ok(consumedParentEvents.some((e) => e.message.senderRunId === RUN_IDS.worker && e.message.recipientRunId === RUN_IDS.parent && e.message.kind === 'progress'));
  assert.ok(consumedParentEvents.some((e) => e.message.relationship === 'peer' && e.message.kind === 'request'));
  assert.ok(consumedParentEvents.some((e) => e.message.relationship === 'peer' && e.message.kind === 'reply'));
  assert.ok(parentTranscript.some((e) => e.type === 'request-outcome' && e.outcome.status === 'replied' && e.projectionId === `request-outcome:${e.outcome.requestId}`));

  const review = apiRuns.find((r) => r.id === RUN_IDS.review);
  const worker = apiRuns.find((r) => r.id === RUN_IDS.worker);
  assert.equal(review.agentInputs.length, 1);
  assert.ok(review.agentInputs[0].consumedAt, 'review peer request input is marked consumed');
  assert.equal(review.agentInputs[0].parentRunId, RUN_IDS.parent, 'review peer request input points to conversation ledger owner');
  assert.equal(parent.agentInputs.length, 2);
  assert.ok(parent.agentInputs.every((input) => input.consumedAt), 'parent inbound inputs are marked consumed');
  assert.ok(parent.agentInputs.every((input) => input.parentRunId === RUN_IDS.parent), 'parent inbound inputs point to conversation ledger owner');
  assert.equal(worker.agentInputs.length, 1);
  assert.ok(worker.agentInputs[0].consumedAt, 'worker request input is marked consumed');
  assert.equal(worker.agentInputs[0].parentRunId, RUN_IDS.parent, 'worker request input points to conversation ledger owner');

  const reviewTranscript = buildReviewTranscript(now);
  const consumedReviewEvents = reviewTranscript.filter((e) => e.type === 'conversation-message' && e.delivery === 'consumed');
  assert.equal(consumedReviewEvents.length, 2);
  assert.ok(reviewTranscript.some((e) => e.type === 'request-outcome' && e.outcome.status === 'replied'));

  const workerTranscript = buildWorkerTranscript(now);
  assert.ok(workerTranscript.some((e) => e.projectionId === `park-notice-sent:${parent.waits[0].id}`), 'worker transcript marks park notice already sent');

  assert.equal(worker.delegation.role, 'worker');
  assert.equal(worker.delegation.workspace.kind, 'shared');
  assert.equal(worker.delegation.workspace.ownerRunId, RUN_IDS.worker);
  assert.equal(worker.delegation.workspace.hostRunId, RUN_IDS.parent);
  assert.equal(worker.delegation.workspace.baselineSha, baseSha);
});
