// Deterministic mock `gh` and `claude` binaries for isolated cockpit audit captures.
// Nothing here contacts GitHub or any AI provider; every response is local fixture JSON.
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export const MOCK_REPO = 'acme-corp/acme-api';

export const MOCK_ISSUES = Object.freeze([
  {
    number: 1,
    title: 'Rotate refresh tokens on concurrent session renewal',
    author: { login: 'maya-chen' },
    createdAt: '2026-12-01T14:20:00Z',
    url: `https://github.com/${MOCK_REPO}/issues/1`,
    body: [
      '## Problem',
      'When two browser tabs refresh an expired access token within 500 ms, the second request invalidates the family and logs the user out.',
      '',
      '## Expected behavior',
      '- Introduce a 5-second grace window on the previous refresh token hash.',
      '- Reject reuse outside the grace window and revoke the token family.',
      '- Emit structured audit logs with `session_id` and `rotation_generation`.',
    ].join('\n'),
    labels: [
      { name: 'bug', color: 'd73a4a' },
      { name: 'auth', color: '0075ca' },
      { name: 'priority:high', color: 'e99695' },
    ],
    assignees: [{ login: 'alex-rivera' }],
    state: 'OPEN',
  },
  {
    number: 2,
    title: 'Add sliding-window rate limiter headers to public API responses',
    author: { login: 'devon-park' },
    createdAt: '2026-12-02T09:45:00Z',
    url: `https://github.com/${MOCK_REPO}/issues/2`,
    body: 'Expose `RateLimit-Limit`, `RateLimit-Remaining`, and `RateLimit-Reset` headers following the IETF draft.',
    labels: [
      { name: 'enhancement', color: 'a2eeef' },
      { name: 'api', color: '5319e7' },
    ],
    assignees: [{ login: 'maya-chen' }],
    state: 'OPEN',
  },
  {
    number: 3,
    title: 'Verify Stripe webhook signature with constant-time compare',
    author: { login: 'samira-patel' },
    createdAt: '2026-12-02T17:10:00Z',
    url: `https://github.com/${MOCK_REPO}/issues/3`,
    body: 'Replace string equality check in `src/billing/webhook-handler.ts` with `crypto.timingSafeEqual` and reject timestamps older than 5 minutes.',
    labels: [
      { name: 'security', color: 'b60205' },
      { name: 'billing', color: '0e8a16' },
    ],
    assignees: [],
    state: 'OPEN',
  },
  {
    number: 4,
    title: 'Emit OpenTelemetry spans for database connection pool waits',
    author: { login: 'alex-rivera' },
    createdAt: '2026-12-03T11:05:00Z',
    url: `https://github.com/${MOCK_REPO}/issues/4`,
    body: 'Track queue latency in milliseconds so p99 spikes show whether queries or pool acquisition stalled.',
    labels: [
      { name: 'observability', color: '1d76db' },
    ],
    assignees: [{ login: 'devon-park' }],
    state: 'OPEN',
  },
]);

export const MOCK_PRS = Object.freeze([
  {
    number: 41,
    title: 'feat(auth): add grace window to refresh token rotation',
    author: { login: 'alex-rivera' },
    createdAt: '2026-12-03T16:30:00Z',
    url: `https://github.com/${MOCK_REPO}/pull/41`,
    body: 'Implements a 5 s grace window for concurrent tab refresh and adds unit coverage for reuse detection.',
    labels: [
      { name: 'auth', color: '0075ca' },
      { name: 'ready-for-review', color: '0e8a16' },
    ],
    isDraft: false,
    additions: 142,
    deletions: 28,
    state: 'OPEN',
  },
  {
    number: 43,
    title: 'fix(billing): reject replayed webhook signatures outside 5m window',
    author: { login: 'samira-patel' },
    createdAt: '2026-12-04T06:15:00Z',
    url: `https://github.com/${MOCK_REPO}/pull/43`,
    body: 'Draft PR verifying timestamp drift and constant-time HMAC digests.',
    labels: [
      { name: 'security', color: 'b60205' },
      { name: 'billing', color: '0e8a16' },
    ],
    isDraft: true,
    additions: 84,
    deletions: 11,
    state: 'OPEN',
  },
]);

export const MOCK_ISSUE_1_COMMENTS = Object.freeze([
  {
    id: 9001,
    user: { login: 'alex-rivera', avatar_url: null },
    created_at: '2026-12-01T16:10:00Z',
    body: 'Reproduced this in staging with two tabs waking from sleep. Storing `previousTokenHash` + `graceExpiresAt` on the session row keeps the lookup O(1) without extra Redis keys.',
    html_url: `https://github.com/${MOCK_REPO}/issues/1#issuecomment-9001`,
  },
  {
    id: 9002,
    user: { login: 'samira-patel', avatar_url: null },
    created_at: '2026-12-02T08:42:00Z',
    body: 'Agreed on 5 seconds. Make sure we still revoke the whole family if the previous hash is replayed *after* `graceExpiresAt` or from a different client fingerprint.',
    html_url: `https://github.com/${MOCK_REPO}/issues/1#issuecomment-9002`,
  },
  {
    id: 9003,
    user: { login: 'maya-chen', avatar_url: null },
    created_at: '2026-12-03T10:15:00Z',
    body: 'Looks solid. Ready to ship once tests cover concurrent renewal and post-grace revocation.',
    html_url: `https://github.com/${MOCK_REPO}/issues/1#issuecomment-9003`,
  },
]);

/** Build a standalone Node executable string for the mock `gh` CLI. */
export function buildMockGhSource() {
  const payload = JSON.stringify({
    repo: MOCK_REPO,
    issues: MOCK_ISSUES,
    prs: MOCK_PRS,
    issue1Comments: MOCK_ISSUE_1_COMMENTS,
  });
  return `#!/usr/bin/env node
const FIXTURE = ${payload};
const args = process.argv.slice(2);
const out = (value) => process.stdout.write(typeof value === 'string' ? value : JSON.stringify(value) + '\\n');

function fieldValue(flag) {
  const idx = args.indexOf(flag);
  return idx >= 0 ? args[idx + 1] : undefined;
}

function handleGraphql() {
  const query = args.find((a) => a.startsWith('query='))?.slice(6) ?? fieldValue('-f')?.replace(/^query=/, '') ?? '';
  if (query.includes('viewer')) return out({ data: { viewer: { login: 'alex-rivera' } } });
  if (query.includes('pullRequests(')) {
    const nodes = FIXTURE.prs.map((p) => ({
      ...p,
      labels: { nodes: p.labels },
    }));
    return out({ data: { repository: { pullRequests: { totalCount: nodes.length, pageInfo: { hasNextPage: false, endCursor: null }, nodes } } } });
  }
  const nodes = FIXTURE.issues.map((i) => ({
    ...i,
    labels: { nodes: i.labels },
    assignees: { nodes: i.assignees },
  }));
  return out({ data: { repository: { issues: { totalCount: nodes.length, pageInfo: { hasNextPage: false, endCursor: null }, nodes } } } });
}

if (args[0] === '--version') {
  out('gh version 2.67.0 (2026-11-10)\\n');
} else if (args[0] === 'auth' && args[1] === 'status') {
  out('github.com\\n  ✓ Logged in to github.com account alex-rivera\\n');
} else if (args[0] === 'repo' && args[1] === 'view') {
  if (args.includes('--jq')) out(FIXTURE.repo + '\\n');
  else out({ nameWithOwner: FIXTURE.repo });
} else if (args[0] === 'api' && args[1] === 'graphql') {
  handleGraphql();
} else if (args[0] === 'api') {
  const path = args[1] ?? '';
  if (path.includes('/comments')) out(FIXTURE.issue1Comments);
  else if (path.includes('/timeline') || path.includes('/reviews') || path.includes('/files')) out([]);
  else if (/\\/issues\\/\\d+$/.test(path) && args.includes('--jq')) out('3\\n');
  else if (/\\/issues\\/\\d+$/.test(path)) out({ comments: 3 });
  else out({});
} else if (args[0] === 'issue' && args[1] === 'view') {
  const num = Number(args[2]);
  const found = FIXTURE.issues.find((i) => i.number === num) ?? FIXTURE.issues[0];
  out(found);
} else if (args[0] === 'pr' && args[1] === 'view') {
  const num = Number(args[2]);
  const found = FIXTURE.prs.find((p) => p.number === num) ?? FIXTURE.prs[0];
  out(found);
} else if (args[0] === 'issue' && args[1] === 'list') {
  out(FIXTURE.issues);
} else if (args[0] === 'pr' && args[1] === 'list') {
  out(FIXTURE.prs);
} else {
  out({});
}
`;
}

export const MOCK_CLAUDE_SKILLS = Object.freeze([
  {
    name: 'api-contract-review',
    display_name: 'api-contract-review',
    description: 'Check HTTP routes and Zod schemas for breaking request or response changes.',
    source: 'project',
  },
  {
    name: 'deploy-check',
    display_name: 'deploy-check',
    description: 'Validate migrations, environment keys, and health endpoints before release.',
    source: 'project',
  },
  {
    name: 'incident-triage',
    display_name: 'incident-triage',
    description: 'Summarize failing alerts, correlate recent deploys, and list rollback steps.',
    source: 'project',
  },
  {
    name: 'code-review',
    display_name: 'code-review',
    description: 'Methodical code review across correctness, tests, security, and maintainability.',
    source: 'user',
  },
  {
    name: 'security:audit',
    display_name: 'security:audit',
    description: 'Inspect authentication, authorization, and secret-handling boundaries.',
    source: 'plugin',
  },
]);

/** Build a standalone Node executable string for the mock `claude` CLI. */
export function buildMockClaudeSource() {
  const skillsJson = JSON.stringify(MOCK_CLAUDE_SKILLS);
  return `#!/usr/bin/env node
const readline = require('node:readline');
const SKILLS = ${skillsJson};
const args = process.argv.slice(2);

if (args.includes('--version') || args.includes('-v')) {
  process.stdout.write('2.1.12 (Claude Code)\\n');
} else if (args.includes('--help')) {
  process.stdout.write('Usage: claude [options]\\n  --input-format <format>\\n  --output-format <format>\\n');
} else if (args[0] === 'auth' && args[1] === 'status') {
  process.stdout.write(JSON.stringify({ loggedIn: true, email: 'alex@acme-corp.example', authMethod: 'oauth' }) + '\\n');
} else if (args.includes('stream-json')) {
  const rl = readline.createInterface({ input: process.stdin });
  rl.on('line', (raw) => {
    let msg;
    try { msg = JSON.parse(raw.trim()); } catch { return; }
    if (msg?.type !== 'control_request') return;
    const subtype = msg.request?.subtype;
    const response = subtype === 'get_skills_dialog'
      ? { skills: SKILLS }
      : subtype === 'list_models'
        ? { models: ['claude-opus-4-6', 'claude-sonnet-4-6', 'claude-haiku-4-5'].map((value) => ({ value, displayName: value })) }
        : {};
    process.stdout.write(JSON.stringify({
      type: 'control_response',
      response: { subtype: 'success', request_id: msg.request_id, response },
    }) + '\\n');
    if (subtype === 'get_skills_dialog') rl.close();
  });
} else {
  process.stdout.write('claude mock ready\\n');
}
`;
}

/**
 * Write executable mock `gh` and `claude` scripts into `<work>/bin` and return their paths. The
 * scripts are extensionless CommonJS, so `bin/package.json` makes `bin` a CommonJS package: an
 * enclosing `"type": "module"` package must not decide their format (hearsay-tools/squawk#5078).
 */
export function writeMockBins(work) {
  const binDir = join(work, 'bin');
  mkdirSync(binDir, { recursive: true });
  writeFileSync(join(binDir, 'package.json'), '{ "type": "commonjs" }\n', 'utf8');
  const ghPath = join(binDir, 'gh');
  const claudePath = join(binDir, 'claude');
  writeFileSync(ghPath, buildMockGhSource(), 'utf8');
  writeFileSync(claudePath, buildMockClaudeSource(), 'utf8');
  chmodSync(ghPath, 0o755);
  chmodSync(claudePath, 0o755);
  return { binDir, ghPath, claudePath };
}
