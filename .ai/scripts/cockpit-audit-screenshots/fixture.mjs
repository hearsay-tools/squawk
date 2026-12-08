// Deterministic multi-project fixture seeding for cockpit UI audit screenshots.
// Builds two realistic Git repositories (acme-api, acme-web), seeds API-managed state
// (automations, prompt templates, config), writes schema-exact runs/waits/transcripts
// via the built store codec, and publishes real HTML reports through the built CLI.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { productEnvEntries } from '../../../packages/cezar/src/core/product-env.ts';
import { RUN_IDS } from './manifest.mjs';
import { MOCK_REPO } from './mock-bins.mjs';

const ACME_API_FILES = Object.freeze({
  'package.json': `${JSON.stringify({
    name: 'acme-api',
    version: '2.4.0',
    private: true,
    type: 'module',
    scripts: { test: 'vitest run', typecheck: 'tsc --noEmit', lint: 'oxlint' },
  }, null, 2)}\n`,
  'README.md': '# acme-api\n\nCore authentication, billing webhooks, and rate-limiting API.\n',
  'CLAUDE.md': '# acme-api instructions\n\nRun `npm test` and `npm run typecheck` before opening a PR.\n',
  'AGENTS.md': '# AGENTS.md\n\nKeep authentication helpers pure and covered by unit tests.\n',
  'src/health.ts': [
    'export interface HealthStatus {',
    '  ok: boolean;',
    '  service: string;',
    '  uptimeSeconds: number;',
    '}',
    '',
    'export function readHealth(uptimeSeconds: number): HealthStatus {',
    '  return { ok: true, service: \'acme-api\', uptimeSeconds: Math.floor(uptimeSeconds) };',
    '}',
    '',
  ].join('\n'),
  'src/auth/token-rotation.ts': [
    'import { createHash, timingSafeEqual } from \'node:crypto\';',
    '',
    'export interface RefreshSession {',
    '  sessionId: string;',
    '  tokenHash: string;',
    '  previousTokenHash?: string;',
    '  generation: number;',
    '  expiresAtMs: number;',
    '}',
    '',
    'export function hashToken(raw: string): string {',
    '  return createHash(\'sha256\').update(raw).digest(\'hex\');',
    '}',
    '',
    'export function hashesMatch(a: string, b: string): boolean {',
    '  const left = Buffer.from(a, \'utf8\');',
    '  const right = Buffer.from(b, \'utf8\');',
    '  return left.length === right.length && timingSafeEqual(left, right);',
    '}',
    '',
    'export function verifyRefreshToken(session: RefreshSession, presented: string, nowMs: number): boolean {',
    '  if (nowMs >= session.expiresAtMs) return false;',
    '  return hashesMatch(session.tokenHash, hashToken(presented));',
    '}',
    '',
  ].join('\n'),
  'src/auth/token-rotation.test.ts': [
    'import { describe, expect, it } from \'vitest\';',
    'import { hashToken, verifyRefreshToken } from \'./token-rotation.ts\';',
    '',
    'describe(\'verifyRefreshToken\', () => {',
    '  it(\'accepts the current active token before expiry\', () => {',
    '    const session = { sessionId: \'s1\', tokenHash: hashToken(\'tok-1\'), generation: 1, expiresAtMs: 10_000 };',
    '    expect(verifyRefreshToken(session, \'tok-1\', 5_000)).toBe(true);',
    '  });',
    '});',
    '',
  ].join('\n'),
  'src/rate-limit/sliding-window.ts': [
    'export interface WindowQuota {',
    '  limit: number;',
    '  remaining: number;',
    '  resetAtEpochSeconds: number;',
    '}',
    '',
    'export function formatRateHeaders(quota: WindowQuota): Record<string, string> {',
    '  return {',
    '    \'RateLimit-Limit\': String(quota.limit),',
    '    \'RateLimit-Remaining\': String(Math.max(0, quota.remaining)),',
    '    \'RateLimit-Reset\': String(quota.resetAtEpochSeconds),',
    '  };',
    '}',
    '',
  ].join('\n'),
  'src/billing/webhook-handler.ts': [
    'import { createHmac, timingSafeEqual } from \'node:crypto\';',
    '',
    'export function verifyWebhookSignature(payload: string, secret: string, expectedHex: string): boolean {',
    '  const digest = createHmac(\'sha256\', secret).update(payload).digest(\'hex\');',
    '  const a = Buffer.from(digest, \'utf8\');',
    '  const b = Buffer.from(expectedHex, \'utf8\');',
    '  return a.length === b.length && timingSafeEqual(a, b);',
    '}',
    '',
  ].join('\n'),
  '.agents/skills/api-contract-review/SKILL.md': [
    '---',
    'name: api-contract-review',
    'description: Check HTTP routes and Zod schemas for breaking request or response changes.',
    '---',
    '',
    '# API Contract Review',
    '',
    'Inspect every modified route handler and verify backward compatibility.',
    '',
  ].join('\n'),
  '.agents/skills/deploy-check/SKILL.md': [
    '---',
    'name: deploy-check',
    'description: Validate migrations, environment keys, and health endpoints before release.',
    '---',
    '',
    '# Deploy Check',
    '',
    'Confirm database migrations are forward-only and every new env key is documented.',
    '',
  ].join('\n'),
  '.agents/skills/incident-triage/SKILL.md': [
    '---',
    'name: incident-triage',
    'description: Summarize failing alerts, correlate recent deploys, and list rollback steps.',
    '---',
    '',
    '# Incident Triage',
    '',
    'Collect error rates, identify the introducing commit, and propose a minimal mitigation.',
    '',
  ].join('\n'),
  '.ai/squawk/workflows/feature-delivery.yaml': [
    'name: feature-delivery',
    'description: Plan the change, implement with tests, and run verification checks.',
    'steps:',
    '  - id: plan',
    '    name: Plan',
    '    prompt: "Outline the minimal design and test cases for: {{task}}"',
    '  - id: implement',
    '    name: Implement',
    '    prompt: "Implement the approved change and add unit tests for: {{task}}"',
    '  - id: verify',
    '    name: Verify',
    '    command: "npm test && npm run typecheck"',
    '    onFail:',
    '      retry: implement',
    '      max: 2',
    '',
  ].join('\n'),
  '.ai/squawk/workflows/bugfix-triage.yaml': [
    'name: bugfix-triage',
    'description: Reproduce a reported bug with a failing test, fix it, and verify.',
    'steps:',
    '  - id: reproduce',
    '    name: Reproduce & fix',
    '    prompt: "Write a regression test first, then fix: {{task}}"',
    '  - id: check',
    '    name: Run suite',
    '    command: "npm test"',
    '',
  ].join('\n'),
});

const TOKEN_ROTATION_UPDATED = [
  'import { createHash, timingSafeEqual } from \'node:crypto\';',
  '',
  'export const DEFAULT_GRACE_WINDOW_MS = 5_000;',
  '',
  'export interface RefreshSession {',
  '  sessionId: string;',
  '  tokenHash: string;',
  '  previousTokenHash?: string;',
  '  graceExpiresAtMs?: number;',
  '  generation: number;',
  '  expiresAtMs: number;',
  '}',
  '',
  'export type VerificationResult =',
  '  | { ok: true; matched: \'current\' | \'grace\' }',
  '  | { ok: false; reason: \'expired\' | \'replay_detected\' | \'invalid\' };',
  '',
  'export function hashToken(raw: string): string {',
  '  return createHash(\'sha256\').update(raw).digest(\'hex\');',
  '}',
  '',
  'export function hashesMatch(a: string, b: string): boolean {',
  '  const left = Buffer.from(a, \'utf8\');',
  '  const right = Buffer.from(b, \'utf8\');',
  '  return left.length === right.length && timingSafeEqual(left, right);',
  '}',
  '',
  'export function verifyRefreshToken(session: RefreshSession, presented: string, nowMs: number): VerificationResult {',
  '  if (nowMs >= session.expiresAtMs) return { ok: false, reason: \'expired\' };',
  '  const presentedHash = hashToken(presented);',
  '  if (hashesMatch(session.tokenHash, presentedHash)) {',
  '    return { ok: true, matched: \'current\' };',
  '  }',
  '  if (session.previousTokenHash && hashesMatch(session.previousTokenHash, presentedHash)) {',
  '    if (session.graceExpiresAtMs !== undefined && nowMs <= session.graceExpiresAtMs) {',
  '      return { ok: true, matched: \'grace\' };',
  '    }',
  '    return { ok: false, reason: \'replay_detected\' };',
  '  }',
  '  return { ok: false, reason: \'invalid\' };',
  '}',
  '',
].join('\n');

const TOKEN_ROTATION_TEST_UPDATED = [
  'import { describe, expect, it } from \'vitest\';',
  'import { hashToken, verifyRefreshToken } from \'./token-rotation.ts\';',
  '',
  'describe(\'verifyRefreshToken\', () => {',
  '  it(\'accepts the current active token before expiry\', () => {',
  '    const session = { sessionId: \'s1\', tokenHash: hashToken(\'tok-2\'), generation: 2, expiresAtMs: 20_000 };',
  '    expect(verifyRefreshToken(session, \'tok-2\', 5_000)).toEqual({ ok: true, matched: \'current\' });',
  '  });',
  '',
  '  it(\'accepts the previous token inside the 5s grace window\', () => {',
  '    const session = {',
  '      sessionId: \'s1\',',
  '      tokenHash: hashToken(\'tok-2\'),',
  '      previousTokenHash: hashToken(\'tok-1\'),',
  '      graceExpiresAtMs: 10_000,',
  '      generation: 2,',
  '      expiresAtMs: 60_000,',
  '    };',
  '    expect(verifyRefreshToken(session, \'tok-1\', 9_500)).toEqual({ ok: true, matched: \'grace\' });',
  '  });',
  '',
  '  it(\'flags replay when the previous token arrives after the grace window\', () => {',
  '    const session = {',
  '      sessionId: \'s1\',',
  '      tokenHash: hashToken(\'tok-2\'),',
  '      previousTokenHash: hashToken(\'tok-1\'),',
  '      graceExpiresAtMs: 10_000,',
  '      generation: 2,',
  '      expiresAtMs: 60_000,',
  '    };',
  '    expect(verifyRefreshToken(session, \'tok-1\', 12_000)).toEqual({ ok: false, reason: \'replay_detected\' });',
  '  });',
  '});',
  '',
].join('\n');

const ACME_WEB_FILES = Object.freeze({
  'package.json': `${JSON.stringify({ name: 'acme-web', version: '1.9.0', private: true, type: 'module', scripts: { dev: 'vite', test: 'vitest run' } }, null, 2)}\n`,
  'README.md': '# acme-web\n\nCustomer dashboard and checkout SPA.\n',
  'src/App.tsx': 'export function App() { return <main><h1>Acme Dashboard</h1></main>; }\n',
});

function git(cwd, env, ...args) {
  return execFileSync('git', ['-C', cwd, ...args], { env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function writeFiles(root, files) {
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(root, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, content, 'utf8');
  }
}

function commitWithDate(cwd, env, message, isoDate) {
  const datedEnv = { ...env, GIT_AUTHOR_DATE: isoDate, GIT_COMMITTER_DATE: isoDate };
  git(cwd, datedEnv, 'add', '-A');
  git(cwd, datedEnv, 'commit', '-q', '-m', message);
}

/** Create deterministic `acme-api` and `acme-web` Git repos, branches, worktree, and local changes. */
export function createAuditRepos({ root, env }) {
  const acmeApi = join(root, 'projects', 'acme-api');
  const acmeWeb = join(root, 'projects', 'acme-web');
  mkdirSync(acmeApi, { recursive: true });
  mkdirSync(acmeWeb, { recursive: true });

  // Build acme-api with multiple realistic commits on main
  git(acmeApi, env, 'init', '-q', '-b', 'main');
  writeFiles(acmeApi, {
    'package.json': ACME_API_FILES['package.json'],
    'README.md': ACME_API_FILES['README.md'],
    'CLAUDE.md': ACME_API_FILES['CLAUDE.md'],
    'AGENTS.md': ACME_API_FILES['AGENTS.md'],
    'src/health.ts': ACME_API_FILES['src/health.ts'],
  });
  commitWithDate(acmeApi, env, 'chore: initialize acme-api service skeleton', '2026-11-28T10:15:00Z');

  writeFiles(acmeApi, {
    'src/auth/token-rotation.ts': ACME_API_FILES['src/auth/token-rotation.ts'],
    'src/auth/token-rotation.test.ts': ACME_API_FILES['src/auth/token-rotation.test.ts'],
  });
  commitWithDate(acmeApi, env, 'feat(auth): add refresh token verification helper', '2026-11-30T14:40:00Z');

  writeFiles(acmeApi, {
    'src/rate-limit/sliding-window.ts': ACME_API_FILES['src/rate-limit/sliding-window.ts'],
    'src/billing/webhook-handler.ts': ACME_API_FILES['src/billing/webhook-handler.ts'],
  });
  commitWithDate(acmeApi, env, 'feat(api): add sliding-window quota headers and webhook verifier', '2026-12-02T11:20:00Z');

  writeFiles(acmeApi, {
    '.agents/skills/api-contract-review/SKILL.md': ACME_API_FILES['.agents/skills/api-contract-review/SKILL.md'],
    '.agents/skills/deploy-check/SKILL.md': ACME_API_FILES['.agents/skills/deploy-check/SKILL.md'],
    '.agents/skills/incident-triage/SKILL.md': ACME_API_FILES['.agents/skills/incident-triage/SKILL.md'],
    '.ai/squawk/workflows/feature-delivery.yaml': ACME_API_FILES['.ai/squawk/workflows/feature-delivery.yaml'],
    '.ai/squawk/workflows/bugfix-triage.yaml': ACME_API_FILES['.ai/squawk/workflows/bugfix-triage.yaml'],
  });
  commitWithDate(acmeApi, env, 'chore(squawk): add project skills and delivery workflows', '2026-12-03T09:05:00Z');

  git(acmeApi, env, 'remote', 'add', 'origin', `https://github.com/${MOCK_REPO}.git`);
  const baseSha = git(acmeApi, env, 'rev-parse', 'HEAD');

  // Secondary branches so /git/branches and /git/not-landed have rich data
  git(acmeApi, env, 'branch', 'feat/oauth-pkce');
  git(acmeApi, env, 'branch', 'fix/retry-jitter');
  git(acmeApi, env, 'checkout', '-q', '-b', `cez/${RUN_IDS.done.slice(0, 8)}`);
  writeFiles(acmeApi, {
    'src/observability/db-pool-spans.ts': 'export function recordPoolWaitSpan(durationMs: number): { name: string; durationMs: number } {\n  return { name: \'db.pool.acquire\', durationMs };\n}\n',
  });
  commitWithDate(acmeApi, env, 'feat(otel): emit spans for database pool acquisition waits', '2026-12-04T04:15:00Z');
  git(acmeApi, env, 'checkout', '-q', 'main');

  // Uncommitted working-tree edits on acme-api main for /git/changes
  writeFiles(acmeApi, {
    'src/health.ts': [
      'export interface HealthStatus {',
      '  ok: boolean;',
      '  service: string;',
      '  version: string;',
      '  uptimeSeconds: number;',
      '}',
      '',
      'export function readHealth(uptimeSeconds: number): HealthStatus {',
      '  return { ok: true, service: \'acme-api\', version: \'2.4.0\', uptimeSeconds: Math.floor(uptimeSeconds) };',
      '}',
      '',
    ].join('\n'),
    'docs/release-notes.md': '# Release 2.4.0\n\n- Grace window for concurrent refresh token renewals.\n- Standard IETF rate-limit response headers.\n',
  });

  // Build acme-web
  git(acmeWeb, env, 'init', '-q', '-b', 'main');
  writeFiles(acmeWeb, ACME_WEB_FILES);
  commitWithDate(acmeWeb, env, 'chore: initialize acme-web frontend', '2026-12-01T08:00:00Z');
  git(acmeWeb, env, 'remote', 'add', 'origin', 'https://github.com/acme-corp/acme-web.git');

  return { acmeApi, acmeWeb, baseSha };
}

/** Create the worktree and two commits for the review task AFTER Phase A, so startup orphan
 *  sweep never deletes an unowned worktree before its run row is written. */
export function createReviewWorktree({ acmeApi, dataDir, env }) {
  const reviewWorktree = join(dataDir, 'worktrees', RUN_IDS.review);
  mkdirSync(dirname(reviewWorktree), { recursive: true });
  git(acmeApi, env, 'worktree', 'add', '-q', '-b', 'cez/22222222', reviewWorktree, 'main');
  writeFiles(reviewWorktree, { 'src/auth/token-rotation.ts': TOKEN_ROTATION_UPDATED });
  commitWithDate(reviewWorktree, env, 'feat(auth): add 5s grace window for concurrent refresh rotation', '2026-12-04T06:20:00Z');
  writeFiles(reviewWorktree, { 'src/auth/token-rotation.test.ts': TOKEN_ROTATION_TEST_UPDATED });
  commitWithDate(reviewWorktree, env, 'test(auth): cover grace window and post-grace replay detection', '2026-12-04T06:32:00Z');
  return reviewWorktree;
}

/** Sum `git diff --numstat -M` from `merge-base(baseBranch, HEAD)`: the same anchor and listing
 *  the Changes API uses for a task worktree. Binary files (`-`) count as zero lines. */
export function readWorktreeDiffStat(cwd, env, baseBranch) {
  const base = git(cwd, env, 'merge-base', baseBranch, 'HEAD');
  const lines = git(cwd, env, 'diff', '--numstat', '-M', base).split('\n').filter(Boolean);
  const stat = { adds: 0, dels: 0, files: lines.length };
  for (const line of lines) {
    const [adds, dels] = line.split('\t');
    stat.adds += Number(adds) || 0;
    stat.dels += Number(dels) || 0;
  }
  return stat;
}

async function apiCall(baseUrl, path, { method = 'GET', body } = {}) {
  const init = body === undefined
    ? { method }
    : { method, body: JSON.stringify(body), headers: { 'content-type': 'application/json', origin: baseUrl } };
  const response = await fetch(`${baseUrl}/api/v1${path}`, init);
  const json = await response.json();
  if (!response.ok) {
    throw new Error(`${method} ${path} answered ${response.status}: ${json.error ?? JSON.stringify(json)}`);
  }
  return json;
}

/** Seed project registration, automations, prompt templates, and config via the live API. */
export async function seedApiState({ cockpit, repos }) {
  const baseUrl = cockpit.url;
  await apiCall(baseUrl, '/projects', { method: 'POST', body: { root: repos.acmeWeb } });
  await apiCall(baseUrl, '/p/acme-web/run-summaries');

  await apiCall(baseUrl, '/p/acme-api/automations', {
    method: 'POST',
    body: {
      name: 'Daily stale-branch digest',
      description: 'Summarize unmerged branches older than 7 days each weekday morning.',
      kind: 'schedule',
      schedule: { type: 'weekdays', hour: 8, minute: 30 },
      task: {
        prompt: 'List unmerged local and remote branches older than 7 days and draft a short cleanup note.',
        workflow: 'bugfix-triage',
        autonomous: true,
      },
      enable: true,
    },
  });

  await apiCall(baseUrl, '/p/acme-api/automations', {
    method: 'POST',
    body: {
      name: 'Triage new security issues',
      description: 'Inspect newly labeled security issues and outline reproduction steps.',
      kind: 'github',
      events: ['issue.labeled'],
      intervalSeconds: 300,
      filters: { changedLabels: ['security'], lookbackDays: 7 },
      task: {
        prompt: 'Inspect issue #{{github.number}} ("{{github.title}}") and summarize affected endpoints and fixes.',
        workflow: 'bugfix-triage',
        autonomous: false,
      },
      enable: false,
    },
  });

  await apiCall(baseUrl, '/p/acme-api/ui-state', {
    method: 'PUT',
    body: {
      promptTemplates: [
        {
          id: 'tpl-retest',
          label: 'Re-run targeted tests',
          text: 'Re-run only the affected unit tests and report any remaining failures.',
        },
        {
          id: 'tpl-pr-summary',
          label: 'Tighten PR description',
          text: 'Update the PR summary with concise verification steps and rollback notes.',
        },
        {
          id: 'tpl-security-check',
          label: 'Check auth boundaries',
          text: 'Audit the diff for secret leaks, missing input validation, and timing attacks.',
          skills: ['api-contract-review'],
        },
      ],
    },
  });

  await apiCall(baseUrl, '/p/acme-api/config', {
    method: 'PUT',
    body: {
      defaultRunner: 'claude',
      systemPrompt: 'Follow strict TypeScript conventions and keep public API errors concise.',
      worktreeRetention: 10,
    },
  });
}

function findDataDir(repoRoot) {
  const squawkDir = join(repoRoot, '.ai/squawk');
  if (existsSync(join(squawkDir, 'runs.db'))) return squawkDir;
  const cezarDir = join(repoRoot, '.ai/cezar');
  if (existsSync(join(cezarDir, 'runs.db'))) return cezarDir;
  mkdirSync(squawkDir, { recursive: true });
  return squawkDir;
}

const WAITING_ASK = Object.freeze({
  requestId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  context: 'Both in-memory and Redis-backed limiters are wired in `src/rate-limit/sliding-window.ts`. Choose how burst traffic should behave when Redis is temporarily unreachable.',
  questions: [
    {
      id: 'fallback-policy',
      header: 'Fallback',
      question: 'How should the API handle requests if the rate-limit store is unreachable?',
      options: [
        { label: 'Fail open with warning (Recommended)', description: 'Allow requests through and emit a structured degraded-mode metric.' },
        { label: 'Local in-memory fallback', description: 'Apply conservative per-instance limits until Redis recovers.' },
        { label: 'Fail closed with 503', description: 'Reject public traffic when quota state cannot be verified.' },
        { label: 'Bypass authenticated callers only', description: 'Fail open for signed-in accounts and limit anonymous IPs locally.' },
      ],
    },
  ],
});

const WEB_WAITING_ASK = Object.freeze({
  requestId: 'ffffffff-ffff-4fff-8fff-ffffffffffff',
  questions: [
    {
      id: 'tier-order',
      header: 'Tier order',
      question: 'Should the Pro tier appear first on narrow phone viewports?',
      options: [
        { label: 'Keep Starter first (Recommended)', description: 'Matches desktop left-to-right order.' },
        { label: 'Pin Pro first', description: 'Highlights the recommended plan above the fold.' },
      ],
    },
  ],
});

export const WAITING_ASK_SEQ = 9;
export const WEB_WAITING_ASK_SEQ = 2;

const PARENT_TASK_WAIT_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

export function buildParentConversation(now) {
  const tMinus = (mins) => new Date(now - mins * 60_000).toISOString();
  const tPlus = (mins) => new Date(now + mins * 60_000).toISOString();
  const peerRequest = {
    id: 'cccccccc-cccc-4ccc-8ccc-ccccccccccc3',
    kind: 'request',
    relationship: 'peer',
    senderRunId: RUN_IDS.parent,
    recipientRunId: RUN_IDS.review,
    text: 'Confirm whether the 5-second token grace window affects webhook replay nonce checks.',
    createdAt: tMinus(18),
    deadline: tPlus(90),
    requestHash: 'd'.repeat(64),
    state: 'accepted',
  };
  const workerRequest = {
    id: 'cccccccc-cccc-4ccc-8ccc-ccccccccccc1',
    kind: 'request',
    senderRunId: RUN_IDS.parent,
    recipientRunId: RUN_IDS.worker,
    text: 'Write regression tests covering expired webhook timestamps (>5m) and invalid HMAC lengths.',
    createdAt: tMinus(14),
    deadline: tPlus(120),
    requestHash: 'b'.repeat(64),
    state: 'accepted',
  };
  const peerReply = {
    id: 'cccccccc-cccc-4ccc-8ccc-ccccccccccc4',
    kind: 'reply',
    relationship: 'peer',
    requestId: peerRequest.id,
    senderRunId: RUN_IDS.review,
    recipientRunId: RUN_IDS.parent,
    text: 'No overlap: refresh rotation hashes stay scoped to session tokens and do not share keys with webhook HMAC nonces.',
    createdAt: tMinus(10),
    requestHash: 'e'.repeat(64),
    state: 'accepted',
  };
  const workerProgress = {
    id: 'cccccccc-cccc-4ccc-8ccc-ccccccccccc2',
    kind: 'progress',
    senderRunId: RUN_IDS.worker,
    recipientRunId: RUN_IDS.parent,
    text: 'Added drift boundary tests in webhook-handler.test.ts; validating constant-time length mismatch cases next.',
    createdAt: tMinus(6),
    requestHash: 'c'.repeat(64),
    state: 'accepted',
  };
  const peerOutcome = {
    requestId: peerRequest.id,
    status: 'replied',
    replyId: peerReply.id,
    observedAt: tMinus(10),
  };
  return {
    messages: [peerRequest, workerRequest, peerReply, workerProgress],
    outcomes: [peerOutcome],
  };
}

function settledConversationInput(message, consumedAt, ledgerOwnerRunId) {
  const conversation = {
    senderRunId: message.senderRunId,
    recipientRunId: message.recipientRunId,
    kind: message.kind,
    ...(message.requestId ? { requestId: message.requestId } : {}),
    ...(message.relationship ? { relationship: message.relationship } : {}),
  };
  return {
    id: message.id,
    source: 'agent',
    parentRunId: ledgerOwnerRunId,
    text: message.text,
    createdAt: message.createdAt,
    deliveredAt: message.createdAt,
    consumedAt,
    conversation,
    ...(message.relationship === 'peer' ? { requestHash: message.requestHash } : {}),
    ...(message.relationship === 'peer' && message.deadline ? { deadline: message.deadline } : {}),
  };
}

function projectedConversationEvents(message, consumedAt) {
  return [
    {
      type: 'conversation-message',
      projectionId: `conversation-message:${message.id}:delivered`,
      message,
      delivery: 'delivered',
      deliveredAt: message.createdAt,
      ts: message.createdAt,
    },
    {
      type: 'conversation-message',
      projectionId: `conversation-message:${message.id}:consumed`,
      message,
      delivery: 'consumed',
      deliveredAt: message.createdAt,
      consumedAt,
      ts: consumedAt,
    },
  ];
}

export function buildApiRuns({ acmeApi, baseSha, reviewWorktree, reviewDiffStat, now }) {
  const tMinus = (mins) => new Date(now - mins * 60_000).toISOString();
  const tPlus = (mins) => new Date(now + mins * 60_000).toISOString();
  const parentConversation = buildParentConversation(now);
  const [peerRequest, workerRequest, peerReply, workerProgress] = parentConversation.messages;

  const waiting = {
    id: RUN_IDS.waiting,
    title: 'Implement sliding-window rate limiter headers on public endpoints',
    titleSummary: 'Add sliding-window rate limit headers',
    workflow: 'feature-delivery',
    task: 'Expose RateLimit-Limit, RateLimit-Remaining, and RateLimit-Reset headers on public API responses (acme-corp/acme-api#2).',
    status: 'waiting',
    archived: false,
    runner: 'claude',
    model: 'claude-sonnet-4-6',
    effort: 'high',
    branch: 'cez/11111111',
    baseBranch: 'main',
    createdAt: tMinus(48),
    startedAt: tMinus(47),
    tokensUsed: 42_600,
    costUsd: 0.34,
    currentStepIndex: 1,
    steps: [
      { id: 'plan', name: 'Plan', kind: 'agent', status: 'done', iterations: 1, tokensUsed: 14_200, costUsd: 0.11, startedAt: tMinus(47), finishedAt: tMinus(41), backend: 'claude' },
      { id: 'implement', name: 'Implement', kind: 'agent', status: 'waiting', iterations: 1, tokensUsed: 28_400, costUsd: 0.23, startedAt: tMinus(40), backend: 'claude' },
      { id: 'verify', name: 'Verify', kind: 'check', status: 'pending', iterations: 0, tokensUsed: 0 },
    ],
    waits: [
      {
        id: WAITING_ASK.requestId,
        kind: 'human',
        source: 'agent',
        via: 'squawk_ask',
        registeredAt: tMinus(12),
        phase: 'open',
        turnId: 'turn-1111-2',
        context: WAITING_ASK.context,
        questions: WAITING_ASK.questions,
        askSeq: WAITING_ASK_SEQ,
      },
    ],
  };

  const review = {
    id: RUN_IDS.review,
    title: 'Rotate refresh tokens with 5-second concurrent grace window',
    titleSummary: 'Add 5s grace window to refresh rotation',
    workflow: 'feature-delivery',
    task: 'Add a 5-second grace window for concurrent refresh token renewals and detect post-grace replay (acme-corp/acme-api#1).',
    status: 'review',
    archived: false,
    runner: 'claude',
    model: 'claude-opus-4-6',
    effort: 'high',
    branch: 'cez/22222222',
    baseBranch: 'main',
    worktreePath: reviewWorktree,
    diffStat: reviewDiffStat,
    pullRequests: [{ number: 41, url: `https://github.com/${MOCK_REPO}/pull/41`, source: 'created' }],
    createdAt: tMinus(110),
    startedAt: tMinus(109),
    finishedAt: tMinus(22),
    tokensUsed: 96_800,
    costUsd: 0.89,
    currentStepIndex: 2,
    steps: [
      { id: 'plan', name: 'Plan', kind: 'agent', status: 'done', iterations: 1, tokensUsed: 18_400, costUsd: 0.16, startedAt: tMinus(109), finishedAt: tMinus(98), backend: 'claude' },
      { id: 'implement', name: 'Implement', kind: 'agent', status: 'done', iterations: 1, tokensUsed: 78_400, costUsd: 0.73, startedAt: tMinus(97), finishedAt: tMinus(26), backend: 'claude' },
      { id: 'verify', name: 'Verify', kind: 'check', status: 'done', iterations: 1, tokensUsed: 0, startedAt: tMinus(25), finishedAt: tMinus(22) },
    ],
    agentInputs: [settledConversationInput(peerRequest, tMinus(17), RUN_IDS.parent)],
  };

  const parent = {
    id: RUN_IDS.parent,
    title: 'Audit billing webhook verification and replay protection',
    titleSummary: 'Audit billing webhook verification',
    workflow: 'quick-task',
    task: 'Audit Stripe webhook signature verification, add timestamp drift checks, and coordinate regression tests.',
    status: 'waiting',
    archived: false,
    runner: 'claude',
    model: 'claude-opus-4-6',
    effort: 'high',
    branch: 'cez/33333333',
    baseBranch: 'main',
    createdAt: tMinus(30),
    startedAt: tMinus(29),
    tokensUsed: 31_200,
    costUsd: 0.29,
    currentStepIndex: 0,
    steps: [
      { id: 'task', name: 'Task', kind: 'agent', status: 'waiting', iterations: 1, tokensUsed: 31_200, costUsd: 0.29, startedAt: tMinus(29), backend: 'claude' },
    ],
    delegation: {
      role: 'root',
      permissions: ['spawn', 'inspect', 'steer', 'stop', 'destroy', 'diff', 'wait'],
      receipts: [
        {
          requestId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
          workerId: RUN_IDS.worker,
          requestHash: 'a'.repeat(64),
        },
      ],
      conversation: parentConversation,
    },
    agentInputs: [
      settledConversationInput(peerReply, tMinus(10), RUN_IDS.parent),
      settledConversationInput(workerProgress, tMinus(6), RUN_IDS.parent),
    ],
    waits: [
      {
        id: PARENT_TASK_WAIT_ID,
        kind: 'task',
        source: 'agent',
        via: 'cez-worker-wait',
        registeredAt: tMinus(16),
        deadline: tPlus(120),
        timeoutSeconds: 7200,
        phase: 'open',
        turnId: 'turn-3333-1',
        ids: [RUN_IDS.worker],
        mode: 'all',
        for: ['settled'],
        relation: 'supervised',
        revisions: [{ taskId: RUN_IDS.worker, revision: 0 }],
        outcomes: [],
      },
    ],
  };

  const worker = {
    id: RUN_IDS.worker,
    title: 'Add webhook timestamp drift and HMAC length tests',
    titleSummary: 'Webhook drift & HMAC tests',
    workflow: 'quick-task',
    task: 'Write regression tests covering expired webhook timestamps and invalid HMAC lengths.',
    status: 'waiting',
    archived: false,
    runner: 'codex',
    model: 'gpt-5.3-codex',
    effort: 'medium',
    branch: 'cez/44444444',
    baseBranch: 'main',
    createdAt: tMinus(19),
    startedAt: tMinus(19),
    tokensUsed: 18_900,
    costUsd: 0.14,
    currentStepIndex: 0,
    steps: [
      { id: 'task', name: 'Task', kind: 'agent', status: 'waiting', iterations: 1, tokensUsed: 18_900, costUsd: 0.14, startedAt: tMinus(19), backend: 'codex' },
    ],
    delegation: {
      role: 'worker',
      permissions: [],
      parentRunId: RUN_IDS.parent,
      workspace: {
        ownerRunId: RUN_IDS.worker,
        resourceId: '99999999-9999-4999-8999-999999999999',
        kind: 'shared',
        path: acmeApi,
        hostRunId: RUN_IDS.parent,
        baselineSha: baseSha,
      },
    },
    agentInputs: [settledConversationInput(workerRequest, tMinus(13), RUN_IDS.parent)],
    waits: [
      {
        id: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
        kind: 'timer',
        source: 'agent',
        via: 'squawk_wait',
        registeredAt: tMinus(4),
        deadline: tPlus(90),
        seconds: 5400,
        phase: 'open',
        turnId: 'turn-4444-1',
        note: 'Recheck integration suite after fixture migration finishes',
      },
    ],
  };

  const done = {
    id: RUN_IDS.done,
    title: 'Emit OpenTelemetry spans for database connection pool waits',
    titleSummary: 'Add OTel spans for DB pool waits',
    workflow: 'quick-task',
    task: 'Instrument database pool acquisition latency with OpenTelemetry spans (acme-corp/acme-api#4).',
    status: 'done',
    archived: false,
    runner: 'claude',
    model: 'claude-sonnet-4-6',
    branch: 'cez/55555555',
    baseBranch: 'main',
    diffStat: { adds: 68, dels: 12, files: 3 },
    pullRequests: [{ number: 39, url: `https://github.com/${MOCK_REPO}/pull/39`, source: 'created' }],
    createdAt: tMinus(240),
    startedAt: tMinus(239),
    finishedAt: tMinus(195),
    tokensUsed: 54_100,
    costUsd: 0.44,
    currentStepIndex: 0,
    steps: [
      { id: 'task', name: 'Task', kind: 'agent', status: 'done', iterations: 1, tokensUsed: 54_100, costUsd: 0.44, startedAt: tMinus(239), finishedAt: tMinus(195), backend: 'claude' },
    ],
  };

  return [waiting, review, parent, worker, done];
}

export function buildWebRuns(now) {
  const tMinus = (mins) => new Date(now - mins * 60_000).toISOString();
  return [
    {
      id: RUN_IDS.webReview,
      title: 'Fix keyboard focus trap inside checkout currency dialog',
      titleSummary: 'Fix focus trap in checkout dialog',
      workflow: 'quick-task',
      task: 'Restore Escape key dismissal and initial focus target in CheckoutPanel.',
      status: 'review',
      archived: false,
      runner: 'codex',
      model: 'gpt-5.3-codex',
      branch: 'cez/66666666',
      baseBranch: 'main',
      diffStat: { adds: 31, dels: 9, files: 2 },
      createdAt: tMinus(75),
      startedAt: tMinus(74),
      finishedAt: tMinus(40),
      tokensUsed: 29_400,
      costUsd: 0.21,
      currentStepIndex: 0,
      steps: [
        { id: 'task', name: 'Task', kind: 'agent', status: 'done', iterations: 1, tokensUsed: 29_400, costUsd: 0.21, startedAt: tMinus(74), finishedAt: tMinus(40), backend: 'codex' },
      ],
    },
    {
      id: RUN_IDS.webWaiting,
      title: 'Switch pricing table to container queries for mobile cards',
      titleSummary: 'Use container queries on pricing cards',
      workflow: 'quick-task',
      task: 'Refactor the pricing grid to avoid horizontal overflow below 400 px.',
      status: 'waiting',
      archived: false,
      runner: 'claude',
      model: 'claude-sonnet-4-6',
      branch: 'cez/77777777',
      baseBranch: 'main',
      createdAt: tMinus(22),
      startedAt: tMinus(21),
      tokensUsed: 16_300,
      costUsd: 0.13,
      currentStepIndex: 0,
      steps: [
        { id: 'task', name: 'Task', kind: 'agent', status: 'waiting', iterations: 1, tokensUsed: 16_300, costUsd: 0.13, startedAt: tMinus(21), backend: 'claude' },
      ],
      waits: [
        {
          id: WEB_WAITING_ASK.requestId,
          kind: 'human',
          source: 'agent',
          via: 'squawk_ask',
          registeredAt: tMinus(8),
          phase: 'open',
          turnId: 'turn-7777-1',
          questions: WEB_WAITING_ASK.questions,
          askSeq: WEB_WAITING_ASK_SEQ,
        },
      ],
    },
  ];
}

function writeTranscript(dataDir, runId, events) {
  const runsDir = join(dataDir, 'runs');
  mkdirSync(runsDir, { recursive: true });
  const lines = events.map((event, idx) => JSON.stringify({ seq: idx, ...event }));
  writeFileSync(join(runsDir, `${runId}.ndjson`), `${lines.join('\n')}\n`, 'utf8');
}

export function buildWaitingTranscript(now) {
  const tMinus = (mins) => new Date(now - mins * 60_000).toISOString();
  return [
    { type: 'step-start', stepId: 'plan', name: 'Plan', kind: 'agent', iteration: 1, ts: tMinus(47) },
    { type: 'text', stepId: 'plan', text: 'Reviewed `src/rate-limit/sliding-window.ts`. I will attach `RateLimit-Limit`, `RateLimit-Remaining`, and `RateLimit-Reset` headers via shared response middleware and add unit tests for burst clamping.', ts: tMinus(43) },
    { type: 'step-end', stepId: 'plan', status: 'done', ts: tMinus(41) },
    { type: 'step-start', stepId: 'implement', name: 'Implement', kind: 'agent', iteration: 1, ts: tMinus(40) },
    { type: 'tool-call', stepId: 'implement', id: 'toolu_wait_1', tool: 'Read', input: { file_path: 'src/rate-limit/sliding-window.ts' }, ts: tMinus(38) },
    { type: 'tool-result', stepId: 'implement', toolCallId: 'toolu_wait_1', result: 'export function formatRateHeaders(quota: WindowQuota): Record<string, string>', ts: tMinus(37) },
    { type: 'tool-call', stepId: 'implement', id: 'toolu_wait_2', tool: 'Bash', input: { command: 'npm test -- src/rate-limit/sliding-window.test.ts', description: 'Run rate limiter unit tests' }, ts: tMinus(20) },
    { type: 'tool-result', stepId: 'implement', toolCallId: 'toolu_wait_2', result: 'Test Files  1 passed (1)\n     Tests  6 passed (6)', ts: tMinus(19) },
    { type: 'text', stepId: 'implement', text: 'The header formatter and middleware are ready. Before finalizing the degraded-store branch, I need one product decision on Redis outage handling.', ts: tMinus(13) },
    { type: 'ask.requested', stepId: 'implement', requestId: WAITING_ASK.requestId, context: WAITING_ASK.context, questions: WAITING_ASK.questions, ts: tMinus(12) },
  ];
}

export function buildWebWaitingTranscript(now) {
  const tMinus = (mins) => new Date(now - mins * 60_000).toISOString();
  return [
    { type: 'step-start', stepId: 'task', name: 'Task', kind: 'agent', iteration: 1, ts: tMinus(21) },
    { type: 'text', stepId: 'task', text: 'Refactored the pricing cards to container queries. Confirm mobile tier order before finalizing.', ts: tMinus(9) },
    { type: 'ask.requested', stepId: 'task', requestId: WEB_WAITING_ASK.requestId, questions: WEB_WAITING_ASK.questions, ts: tMinus(8) },
  ];
}

export function buildParentTranscript(now) {
  const tMinus = (mins) => new Date(now - mins * 60_000).toISOString();
  const { messages, outcomes } = buildParentConversation(now);
  const [peerRequest, workerRequest, peerReply, workerProgress] = messages;
  const [peerOutcome] = outcomes;
  return [
    { type: 'step-start', stepId: 'task', name: 'Task', kind: 'agent', iteration: 1, ts: tMinus(29) },
    { type: 'text', stepId: 'task', text: 'Audited Stripe webhook HMAC checks and coordinated regression coverage across peer and worker tasks.', ts: tMinus(19) },
    ...projectedConversationEvents(peerRequest, tMinus(17)),
    ...projectedConversationEvents(workerRequest, tMinus(13)),
    ...projectedConversationEvents(peerReply, tMinus(10)),
    { type: 'request-outcome', projectionId: `request-outcome:${peerOutcome.requestId}`, outcome: peerOutcome, ts: tMinus(10) },
    ...projectedConversationEvents(workerProgress, tMinus(6)),
  ];
}

export function buildReviewTranscript(now) {
  const tMinus = (mins) => new Date(now - mins * 60_000).toISOString();
  const { messages, outcomes } = buildParentConversation(now);
  const [peerRequest, , peerReply] = messages;
  const [peerOutcome] = outcomes;
  return [
    { type: 'step-start', stepId: 'plan', name: 'Plan', kind: 'agent', iteration: 1, ts: tMinus(109) },
    { type: 'text', stepId: 'plan', text: 'Plan: persist `previousTokenHash` and `graceExpiresAtMs` (`now + 5_000`), accept the previous hash inside the window, and flag `replay_detected` outside it.', ts: tMinus(100) },
    { type: 'step-end', stepId: 'plan', status: 'done', ts: tMinus(98) },
    { type: 'step-start', stepId: 'implement', name: 'Implement', kind: 'agent', iteration: 1, ts: tMinus(97) },
    { type: 'tool-call', stepId: 'implement', id: 'toolu_rev_1', tool: 'Edit', input: { file_path: 'src/auth/token-rotation.ts' }, ts: tMinus(60) },
    { type: 'tool-result', stepId: 'implement', toolCallId: 'toolu_rev_1', result: 'Updated src/auth/token-rotation.ts (+41 / -5)', ts: tMinus(59) },
    { type: 'text', stepId: 'implement', text: 'Implemented the 5-second grace window and added three unit tests covering active renewal, grace-window renewal, and post-grace replay revocation.', ts: tMinus(27) },
    { type: 'step-end', stepId: 'implement', status: 'done', ts: tMinus(26) },
    { type: 'step-start', stepId: 'verify', name: 'Verify', kind: 'check', iteration: 1, ts: tMinus(25) },
    { type: 'tool-call', stepId: 'verify', id: 'toolu_rev_2', tool: 'Bash', input: { command: 'npm test && npm run typecheck', description: 'Verify tests and types' }, ts: tMinus(24) },
    { type: 'tool-result', stepId: 'verify', toolCallId: 'toolu_rev_2', result: 'Test Files  1 passed (1)\n     Tests  3 passed (3)\nTypecheck clean.', ts: tMinus(22) },
    { type: 'step-end', stepId: 'verify', status: 'done', ts: tMinus(22) },
    ...projectedConversationEvents(peerRequest, tMinus(17)),
    ...projectedConversationEvents(peerReply, tMinus(10)),
    { type: 'request-outcome', projectionId: `request-outcome:${peerOutcome.requestId}`, outcome: peerOutcome, ts: tMinus(10) },
  ];
}

export function buildWorkerTranscript(now) {
  const tMinus = (mins) => new Date(now - mins * 60_000).toISOString();
  const { messages } = buildParentConversation(now);
  const [, workerRequest, , workerProgress] = messages;
  return [
    { type: 'step-start', stepId: 'task', name: 'Task', kind: 'agent', iteration: 1, ts: tMinus(19) },
    ...projectedConversationEvents(workerRequest, tMinus(13)),
    ...projectedConversationEvents(workerProgress, tMinus(6)),
    { type: 'note', projectionId: `park-notice-sent:${PARENT_TASK_WAIT_ID}`, message: 'Parent notified of timer wait.', ts: tMinus(4) },
  ];
}

function seedTranscripts(apiDataDir, webDataDir, now) {
  writeTranscript(apiDataDir, RUN_IDS.waiting, buildWaitingTranscript(now));
  writeTranscript(webDataDir, RUN_IDS.webWaiting, buildWebWaitingTranscript(now));
  writeTranscript(apiDataDir, RUN_IDS.review, buildReviewTranscript(now));
  writeTranscript(apiDataDir, RUN_IDS.parent, buildParentTranscript(now));
  writeTranscript(apiDataDir, RUN_IDS.worker, buildWorkerTranscript(now));
}

function publishSampleReports({ work, apiDataDir, cli, env }) {
  const reportsTmp = join(work, 'sample-reports');
  mkdirSync(reportsTmp, { recursive: true });
  const reportCss = 'body{font-family:system-ui,-apple-system,sans-serif;max-width:680px;margin:2rem auto;padding:0 1.25rem;color:#111827;line-height:1.5}h1{font-size:1.35rem;margin-bottom:.5rem}.meta{color:#6b7280;font-size:.875rem;margin-bottom:1.25rem}table{width:100%;border-collapse:collapse;margin-top:1rem}th,td{text-align:left;padding:.5rem .75rem;border-bottom:1px solid #e5e7eb;font-size:.9rem}';
  const files = [
    {
      name: 'token-rotation-audit.html',
      html: `<!doctype html><html><head><meta charset="utf-8"><title>Refresh Token Grace Window Audit</title><style>${reportCss}</style></head><body><h1>Refresh Token Grace Window Audit</h1><p class="meta">acme-api · cez/22222222 · 3/3 scenarios verified</p><p>Verified 5-second grace window under concurrent tab renewals with zero false lockouts and immediate family revocation on post-grace replay.</p><table><tr><th>Scenario</th><th>Result</th><th>Latency</th></tr><tr><td>Active token renewal</td><td>Pass</td><td>1.2 ms</td></tr><tr><td>Concurrent tab within 5 s</td><td>Pass (grace)</td><td>1.4 ms</td></tr><tr><td>Replay after 5 s</td><td>Revoked</td><td>0.9 ms</td></tr></table></body></html>\n`,
    },
    {
      name: 'latency-benchmark.html',
      html: `<!doctype html><html><head><meta charset="utf-8"><title>Rate Limiter P99 Latency Benchmark</title><style>${reportCss}</style></head><body><h1>Rate Limiter P99 Latency Benchmark</h1><p class="meta">acme-api · 10,000 req/s steady load</p><p>Standard IETF rate-limit header formatting adds 0.04 ms at p99 across all public API routes.</p><table><tr><th>Percentile</th><th>Baseline</th><th>With headers</th></tr><tr><td>p50</td><td>1.10 ms</td><td>1.11 ms</td></tr><tr><td>p95</td><td>2.84 ms</td><td>2.87 ms</td></tr><tr><td>p99</td><td>4.12 ms</td><td>4.16 ms</td></tr></table></body></html>\n`,
    },
  ];
  const artifactsDir = join(apiDataDir, 'runs', `${RUN_IDS.review}-artifacts`);
  mkdirSync(artifactsDir, { recursive: true });
  for (const file of files) {
    const srcPath = join(reportsTmp, file.name);
    writeFileSync(srcPath, file.html, 'utf8');
    execFileSync(process.execPath, [cli, 'artifact', 'publish', srcPath], {
      env: {
        ...env,
        ...productEnvEntries('ARTIFACTS_DIR', artifactsDir, true),
        ...productEnvEntries('TASK_ID', RUN_IDS.review, true),
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  }
}

/** Seed deterministic runs, transcripts, and published HTML reports using the built store codec. */
export async function seedRunsAndReports({ buildDir, repos, work, cli, env }) {
  const { RunDatabase } = await import(pathToFileURL(join(buildDir, 'dist/runs/run-database.js')).href);
  const { encodeRunRow } = await import(pathToFileURL(join(buildDir, 'dist/runs/run-row.js')).href);
  const { runRecordSchema } = await import(pathToFileURL(join(buildDir, 'dist/runs/run-decode.js')).href);

  const now = Date.now();
  const apiDataDir = findDataDir(repos.acmeApi);
  const webDataDir = findDataDir(repos.acmeWeb);
  const reviewWorktree = createReviewWorktree({ acmeApi: repos.acmeApi, dataDir: apiDataDir, env });
  const reviewDiffStat = readWorktreeDiffStat(reviewWorktree, env, 'main');

  seedTranscripts(apiDataDir, webDataDir, now);
  publishSampleReports({ work, apiDataDir, cli, env });

  const validateAndEncode = (run) => {
    const parsed = runRecordSchema.parse(run);
    if (parsed.delegation?.role === 'invalid') {
      throw new Error(`seeded run ${run.id} delegation was quarantined as invalid`);
    }
    return encodeRunRow(parsed);
  };

  const apiDb = RunDatabase.open(join(apiDataDir, 'runs.db'));
  try {
    const rows = buildApiRuns({ acmeApi: repos.acmeApi, baseSha: repos.baseSha, reviewWorktree, reviewDiffStat, now }).map(validateAndEncode);
    apiDb.transaction({ upserts: rows, deletes: [], meta: { 'reports-backfill-complete': null } });
  } finally {
    apiDb.close();
  }

  const webDb = RunDatabase.open(join(webDataDir, 'runs.db'));
  try {
    const rows = buildWebRuns(now).map(validateAndEncode);
    webDb.transaction({ upserts: rows, deletes: [] });
  } finally {
    webDb.close();
  }
}
