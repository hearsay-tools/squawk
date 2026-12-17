'use strict';
// Trusted CI code: run the base branch's `.ai/skills/auto-merge/check.mjs` against
// a PR's live title and Git diff when the PR carries the `auto-merge` label.
// The PR head is read from Git objects and is never checked out or executed.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');
const { resolvePullRequest } = require('./baseline-growth.cjs');

const AUTO_MERGE_LABEL = 'auto-merge';
const DEFAULT_SCRIPT = path.resolve(__dirname, '../../.ai/skills/auto-merge/check.mjs');
const SHA_PATTERN = /^[a-f0-9]{40}$/;

function hasAutoMergeLabel(labels) {
  return Array.isArray(labels) && labels.some(item => (typeof item === 'string' ? item : item?.name) === AUTO_MERGE_LABEL);
}

function validRev(rev) {
  return typeof rev === 'string' && rev.length > 0 && !rev.startsWith('-');
}

function extractReasons(stdout) {
  return stdout.split(/\r?\n/).filter(line => line.startsWith('- ')).map(line => line.slice(2));
}

function spawnAutoMergeCheck({ cwd, script, title, body, base, head, sdlcTools }) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'auto-merge-body-'));
  try {
    const bodyFile = path.join(tmpDir, 'pr-body.md');
    fs.writeFileSync(bodyFile, typeof body === 'string' ? body : '', 'utf8');
    const args = [script, `--title=${title ?? ''}`, `--body-file=${bodyFile}`, `--base=${base}`, `--head=${head}`];
    if (sdlcTools !== undefined) args.push(`--sdlc-tools=${sdlcTools}`);
    return spawnSync(process.execPath, args, { cwd, encoding: 'utf8', maxBuffer: 64 << 20 });
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

function runAutoMergeCheck({ cwd = process.cwd(), script = DEFAULT_SCRIPT, title, body = '', base, head, sdlcTools }) {
  if (!validRev(base) || !validRev(head)) {
    const reason = 'invalid base or head commit for auto-merge qualification';
    return { qualifies: false, status: 2, output: `DOES NOT QUALIFY\n- ${reason}`, reasons: [reason] };
  }
  const result = spawnAutoMergeCheck({ cwd, script, title, body, base, head, sdlcTools });
  if (result.error) {
    const reason = `the check failed to run: ${result.error.message}`;
    return { qualifies: false, status: result.status, output: `DOES NOT QUALIFY\n- ${reason}`, reasons: [reason] };
  }
  if (result.signal) {
    const reason = `the check terminated by signal ${result.signal}`;
    return { qualifies: false, status: result.status, output: `DOES NOT QUALIFY\n- ${reason}`, reasons: [reason] };
  }
  const stdout = String(result.stdout ?? '').trim();
  const stderr = String(result.stderr ?? '').trim();
  const firstLine = stdout.split(/\r?\n/)[0] ?? '';
  const qualifies = result.status === 0 && firstLine === 'QUALIFIES';
  const reasons = extractReasons(stdout);
  const combined = [stdout, stderr].filter(Boolean).join('\n');
  if (!qualifies && reasons.length === 0) {
    const detail = stderr ? `: ${stderr.split(/\r?\n/)[0]}` : '';
    const fallback = `check.mjs exited with status ${result.status}${detail}`;
    return { qualifies: false, status: result.status, output: combined || `DOES NOT QUALIFY\n- ${fallback}`, reasons: [fallback] };
  }
  return { qualifies, status: result.status, output: combined || (qualifies ? 'QUALIFIES' : 'DOES NOT QUALIFY'), reasons };
}

function hasCommit(cwd, sha) {
  try {
    execFileSync('git', ['cat-file', '-e', `${sha}^{commit}`], { cwd, stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

function ensureQueueHead(cwd, head) {
  if (hasCommit(cwd, head)) return;
  execFileSync('git', ['fetch', '--no-tags', '--depth=1', 'origin', head], { cwd, encoding: 'utf8', stdio: 'pipe' });
  const fetched = execFileSync('git', ['rev-parse', 'FETCH_HEAD'], { cwd, encoding: 'utf8', stdio: 'pipe' }).trim();
  if (fetched !== head) throw new Error('Fetched queue head does not match merge group');
}

async function checkPullRequest({ github, context, core, cwd = process.cwd(), script = DEFAULT_SCRIPT, sdlcTools, runner = runAutoMergeCheck }) {
  const resolved = await resolvePullRequest({ github, context, cwd });
  if (!resolved) return { checked: false, qualifies: true };
  const { pr, head, mergeBase } = resolved;
  if (!hasAutoMergeLabel(pr.labels)) {
    core.info('PR does not carry the auto-merge label; skipping qualification check.');
    return { checked: false, qualifies: true };
  }
  const result = runner({ cwd, script, title: pr.title, body: pr.body ?? '', base: mergeBase, head, sdlcTools });
  await core.summary.addRaw(`## Auto-merge qualification\n\n${result.output}\n`).write();
  if (result.qualifies) {
    core.info(result.output);
    return { checked: true, ...result };
  }
  core.setFailed(`${result.output}\nRemove the ${AUTO_MERGE_LABEL} label to follow this PR under owner review, or adjust the PR so it qualifies.`);
  return { checked: true, ...result };
}

function checkQueuePullRequest({ cwd = process.cwd(), script = DEFAULT_SCRIPT, pr, base, head, sdlcTools, runner = runAutoMergeCheck }) {
  if (!hasAutoMergeLabel(pr?.labels)) return { checked: false, qualifies: true };
  if (!SHA_PATTERN.test(base ?? '') || !SHA_PATTERN.test(head ?? '')) {
    throw new Error('Invalid queue commits for auto-merge qualification');
  }
  ensureQueueHead(cwd, head);
  const result = runner({ cwd, script, title: pr.title, body: pr.body ?? '', base, head, sdlcTools });
  if (!result.qualifies) throw new Error(`Auto-merge PR does not qualify:\n${result.output}`);
  return { checked: true, ...result };
}

module.exports = {
  AUTO_MERGE_LABEL,
  hasAutoMergeLabel,
  runAutoMergeCheck,
  checkPullRequest,
  checkQueuePullRequest,
};
