#!/usr/bin/env node
'use strict';

// Shows an open pre-PR review round on GitHub (hearsay-tools/squawk#4394).
//
//   node .github/scripts/pre-pr-review.cjs <open|clean|blocked> --pr <n> --repo <owner/name>
//   node .github/scripts/pre-pr-review.cjs body --pr <n> --repo <owner/name> --file <path>
//
// `open` and `blocked` add the `pre-pr-review` PR label and write the matching
// banner at the top of the PR body; `clean` removes both. `body` writes an updated
// PR body from `--file` (or `-` for stdin) while preserving any active
// `<!-- pre-pr-review:start -->...<!-- pre-pr-review:end -->` banner on the live PR.
// The label stays across pushes until a review round clears it. PR Readiness keeps
// the card In progress and arm-check.mjs refuses to arm while the label is present.

const fs = require('node:fs');
const { execFileSync } = require('node:child_process');
const { parseArgs } = require('node:util');

const REVIEW_LABEL = 'pre-pr-review';
const ACTIONS = { open: 'add', clean: 'remove', blocked: 'add', body: 'preserve' };
const BANNER_START = '<!-- pre-pr-review:start -->';
const BANNER_END = '<!-- pre-pr-review:end -->';
const BANNERS = {
  open: '> [!WARNING]\n> ⏳ **Review open.** A pre-PR review round runs on this head. Do not queue this PR until the round is clean.',
  blocked: '> [!CAUTION]\n> ⛔ **Review found a finding scored 5 or more.** Do not queue this PR until a fix passes its round.',
};
const REPO_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*\/[A-Za-z0-9._-]+$/;
const USAGE = [
  'Usage:',
  '  node .github/scripts/pre-pr-review.cjs <open|clean|blocked> --pr <n> --repo <owner/name>',
  '  node .github/scripts/pre-pr-review.cjs body --pr <n> --repo <owner/name> --file <path>',
].join('\n');

function validateRepo(repo) {
  if (typeof repo !== 'string' || !REPO_PATTERN.test(repo)) {
    throw new Error('--repo takes <owner/name>');
  }
  const [owner, name] = repo.split('/');
  if (owner === '.' || owner === '..' || name === '.' || name === '..') {
    throw new Error('--repo takes <owner/name>');
  }
  return repo;
}

function stripBanners(body) {
  let rest = String(body ?? '');
  for (;;) {
    const start = rest.indexOf(BANNER_START);
    const end = start < 0 ? -1 : rest.indexOf(BANNER_END, start);
    if (end < 0) break;
    rest = rest.slice(0, start) + rest.slice(end + BANNER_END.length).replace(/^(?:\r?\n)+/, '');
  }
  return rest;
}

function extractBanner(body) {
  const text = String(body ?? '');
  const start = text.indexOf(BANNER_START);
  const end = start < 0 ? -1 : text.indexOf(BANNER_END, start);
  if (end < 0) return null;
  return text.slice(start, end + BANNER_END.length);
}

// The body without any banner block, then the new banner for `action` on top.
function bannerBody(body, action) {
  const rest = stripBanners(body);
  const banner = BANNERS[action];
  return banner ? `${BANNER_START}\n${banner}\n${BANNER_END}\n\n${rest}` : rest;
}

// Writes `nextBody` while preserving any active banner block from `currentBody`.
function preserveBannerBody(currentBody, nextBody) {
  const banner = extractBanner(currentBody);
  const rest = stripBanners(nextBody);
  return banner ? `${banner}\n\n${rest}` : rest;
}

function parse(argv) {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      pr: { type: 'string' },
      repo: { type: 'string' },
      file: { type: 'string' },
      help: { type: 'boolean', short: 'h' },
    },
  });
  if (values.help) return { help: true };
  const [action, ...extra] = positionals;
  if (!Object.hasOwn(ACTIONS, action ?? '') || extra.length) {
    throw new Error('pass one action: open, clean, blocked or body');
  }
  const pr = Number(values.pr);
  if (!Number.isSafeInteger(pr) || pr <= 0) throw new Error('--pr takes a pull request number');
  const repo = validateRepo(values.repo);
  if (action === 'body') {
    if (!values.file || !values.file.trim()) throw new Error('--file takes a body file path');
    return { action, pr, repo, file: values.file };
  }
  if (values.file !== undefined) throw new Error('--file is only valid with the body action');
  return { action, pr, repo };
}

function readBodyFile(file) {
  return fs.readFileSync(file === '-' ? 0 : file, 'utf8');
}

function updateBody({ pr, repo, file, readFile = readBodyFile, gh, log }) {
  const fullName = validateRepo(repo);
  const nextBody = readFile(file);
  const live = JSON.parse(gh(['pr', 'view', String(pr), '--repo', fullName, '--json', 'body,labels']));
  const hasLabel = Array.isArray(live.labels) && live.labels.some(label => label?.name === REVIEW_LABEL);
  const current = String(live.body ?? '');
  const activeBanner = extractBanner(current);
  const next = preserveBannerBody(current, nextBody);
  const bodyChanged = next !== current;
  if (bodyChanged) {
    gh(['pr', 'edit', String(pr), '--repo', fullName, '--body-file', '-'], next);
    if (activeBanner) log(`PR #${pr} body updated (banner preserved).`);
    else if (hasLabel) log(`PR #${pr} body updated (warning: ${REVIEW_LABEL} label is set without a banner).`);
    else log(`PR #${pr} body updated.`);
  }
  return {
    label: 'unchanged',
    banner: activeBanner ? 'preserved' : 'unchanged',
    body: bodyChanged ? 'updated' : 'unchanged',
  };
}

// `gh(args, input)` runs the GitHub CLI and returns its stdout.
function run(options) {
  if (options.action === 'body') return updateBody(options);
  const { action, pr, repo, gh, log } = options;
  const fullName = validateRepo(repo);
  const live = JSON.parse(gh(['pr', 'view', String(pr), '--repo', fullName, '--json', 'body,labels']));
  const hasLabel = Array.isArray(live.labels) && live.labels.some(label => label?.name === REVIEW_LABEL);
  const current = String(live.body ?? '');
  const next = bannerBody(current, action);
  const bodyChanged = next !== current;
  let label = 'unchanged';
  let banner = 'unchanged';
  if (ACTIONS[action] === 'add') {
    if (!hasLabel) {
      gh(['api', '-X', 'POST', `repos/${fullName}/issues/${pr}/labels`, '-f', `labels[]=${REVIEW_LABEL}`]);
      label = 'added';
      log(`PR #${pr} label ${REVIEW_LABEL} added.`);
    }
    if (bodyChanged) {
      gh(['pr', 'edit', String(pr), '--repo', fullName, '--body-file', '-'], next);
      banner = 'written';
      log(`PR #${pr} banner written.`);
    }
  } else {
    if (bodyChanged) {
      gh(['pr', 'edit', String(pr), '--repo', fullName, '--body-file', '-'], next);
      banner = 'removed';
      log(`PR #${pr} banner removed.`);
    }
    if (hasLabel) {
      gh(['api', '-X', 'DELETE', `repos/${fullName}/issues/${pr}/labels/${encodeURIComponent(REVIEW_LABEL)}`]);
      label = 'removed';
      log(`PR #${pr} label ${REVIEW_LABEL} removed.`);
    }
  }
  return { label, banner };
}

function ghCli(args, input) {
  return execFileSync('gh', args, { encoding: 'utf8', input, maxBuffer: 16 << 20, stdio: ['pipe', 'pipe', 'pipe'] });
}

if (require.main === module) {
  try {
    const parsed = parse(process.argv.slice(2));
    if (parsed.help) {
      console.log(USAGE);
    } else {
      run({ ...parsed, gh: ghCli, log: line => console.log(line) });
    }
  } catch (error) {
    console.error(`pre-pr-review: ${String(error.stderr || error.message).trim().split('\n')[0]}`);
    process.exit(2);
  }
}

module.exports = { REVIEW_LABEL, ACTIONS, BANNER_START, BANNER_END, USAGE, extractBanner, bannerBody, preserveBannerBody, parse, run };
