#!/usr/bin/env node
// Decides whether auto-merge may be armed on a pull request's current head. Prints
// ARM <head sha>, WAIT or DO NOT ARM, then one line per reason. Exit 0 only for ARM;
// WAIT and DO NOT ARM exit 1; an error exits 2, which counts as do not arm.
//
// Usage: node .ai/skills/auto-merge/arm-check.mjs --pr <number> --head <reviewed sha> [--repo <owner/name>] [--track <track>]
// --head is the head the reviewer round and the auto-merge decision covered; a live
// head that differs refuses. The repository defaults to the one `gh repo view` resolves.
//
// The review apps (docs/sdlc/ci.md § Review apps) post threads after CI and the local
// review round settle. The `Protect main` ruleset requires every thread resolved, so
// queue admission removes a PR armed with an open thread. This check reads the same
// threads as queue admission: every page, outdated threads included, any author.
// It also waits while a review app can still post on the head
// (.github/scripts/review-apps.cjs). It refuses while the
// pull request carries the `pre-pr-review` label (.github/scripts/pre-pr-review.cjs):
// a review round is open, or found a finding scored 5 or more.
import { createRequire } from 'node:module'
import { parseArgs } from 'node:util'
import { checkEvidence } from './evidence.mjs'

const require = createRequire(import.meta.url)
const { listReviewThreads } = require('../../../.github/scripts/review-threads.cjs')
const { REVIEW_LABEL } = require('../../../.github/scripts/pre-pr-review.cjs')
const { readReviewApps, ghReader, splitRepo, graphqlClient } = require('../../../.github/scripts/review-apps.cjs')

function hasReviewLabel(labels) {
  return Array.isArray(labels) && labels.some((label) => (typeof label === 'string' ? label : label?.name) === REVIEW_LABEL)
}

/**
 * The arming decision for one pull request: 'arm', 'wait' or 'refuse'. `reviewedHead`
 * is the head the reviewer round covered. `read` is a review-apps reader
 * (.github/scripts/review-apps.cjs): `read.pull()` returns `{ head, createdAt, labels }`
 * for the live pull request. `github.graphql` answers like Octokit's: the `data` object
 * of a GraphQL reply.
 */
export async function decideArm({ github, reviewedHead, read, owner, repo, pullNumber, now = Date.now() }) {
  const before = await read.pull()
  if (before.head !== reviewedHead) {
    return { outcome: 'refuse', head: before.head, reasons: [`the head is ${before.head}, not the reviewed head ${reviewedHead}: decide again for the new head`] }
  }
  // Review apps first: a review that finishes after this read posted its threads
  // before the thread read below, so a settled app never hides one of its threads.
  const apps = await readReviewApps({ read, pull: before, now })
  const threads = await listReviewThreads({ github, owner, repo, pullNumber })
  const after = await read.pull()
  if (after.head !== before.head) return { outcome: 'refuse', head: after.head, reasons: [`the head moved from ${before.head} to ${after.head} during the check`] }
  const unresolved = threads.filter((thread) => !thread.isResolved).length
  if (unresolved > 0) {
    return { outcome: 'refuse', head: before.head, reasons: [`${unresolved} unresolved review thread${unresolved === 1 ? '' : 's'}: answer each one first`] }
  }
  if (hasReviewLabel(after.labels)) {
    return { outcome: 'refuse', head: before.head, reasons: [`the PR carries the ${REVIEW_LABEL} label: arm only after the review round marks it clean`] }
  }
  const busy = apps.filter((app) => app.reviewing)
  if (busy.length > 0) return { outcome: 'wait', head: before.head, reasons: busy.map((app) => `${app.name} ${app.reason}: run the check again in 5 minutes`) }
  return { outcome: 'arm', head: before.head, reasons: [] }
}

if (import.meta.main) {
  try {
    const { values } = parseArgs({ options: { track: { type: 'string', default: 'direct' }, pr: { type: 'string' }, head: { type: 'string' }, repo: { type: 'string' } } })
    const pullNumber = Number(values.pr)
    if (!Number.isSafeInteger(pullNumber) || pullNumber <= 0) throw new Error('pass --pr <number>')
    if (!/^[0-9a-f]{40}$/.test(values.head ?? '')) throw new Error('pass --head <the reviewed 40-character sha>')
    const { fullName, owner, repo } = splitRepo(values)
    const result = await decideArm({
      github: graphqlClient(), reviewedHead: values.head, read: ghReader(fullName, pullNumber), owner, repo, pullNumber,
    })
    // The scheduled manifest refresh creates its own bot PR from trusted main.
    // It has no delivery worktree. Keep all GitHub checks above for that job.
    const refresh = process.env.GITHUB_ACTIONS === 'true' && process.env.GITHUB_JOB === 'propose'
      && fullName === 'hearsay-tools/squawk'
      && process.env.GITHUB_WORKFLOW_REF === `${fullName}/.github/workflows/refresh-test-durations.yml@refs/heads/main`
    if (result.outcome === 'arm' && !refresh) checkEvidence('merge', result.head, values.track)
    console.log({ arm: `ARM ${result.head}`, wait: 'WAIT', refuse: 'DO NOT ARM' }[result.outcome])
    for (const reason of result.reasons) console.log(`- ${reason}`)
    process.exit(result.outcome === 'arm' ? 0 : 1)
  } catch (error) {
    console.log('DO NOT ARM')
    console.log(`- the check failed: ${String(error.stderr || error.message).trim().split('\n')[0]}`)
    process.exit(2)
  }
}
