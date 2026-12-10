'use strict';

// Warns in a `main` push run summary when the pushed commit has no refs/squeal/<sha>
// (docs/sdlc/ci.md § Squeal shared results; hearsay-tools/cezarion#3293). It never throws:
// publication stays outside the required checks, so this only reports.
//
// The merge group publishes the ref beside the merge, off the queue's critical path, so the
// ref usually appears a minute or two after the push run starts. A missing ref is looked up
// again every `everyMs` until `waitMs` has passed; only then does it warn.
const EVERY_MS = 15_000;

async function squealRefWarning({ github, owner, repo, sha, waitMs = 0, everyMs = EVERY_MS, now = Date.now, sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)) }) {
  if (!/^[0-9a-f]{40}$/.test(sha)) return { state: 'invalid', warning: `No Squeal ref check: \`${String(sha).slice(0, 80)}\` is not a commit SHA.` };
  const deadline = now() + waitMs;
  for (;;) {
    try {
      await github.request('GET /repos/{owner}/{repo}/git/ref/{ref}', { owner, repo, ref: `squeal/${sha}` });
      return { state: 'present' };
    } catch (error) {
      if (error?.status !== 404) {
        return { state: 'unknown', warning: `Could not read \`refs/squeal/${sha}\` (HTTP ${Number.isInteger(error?.status) ? error.status : 'error'}), so its presence is unknown.` };
      }
    }
    const left = deadline - now();
    if (left <= 0) break;
    // bound: the caller's waitMs, which the workflow keeps under the job's timeout-minutes.
    await sleep(Math.min(everyMs, left));
  }
  const minutes = waitMs / 60_000;
  const span = Number.isInteger(minutes) ? `${minutes} minute${minutes === 1 ? '' : 's'}` : `${Math.round(waitMs / 1000)} seconds`;
  const waited = waitMs > 0 ? ` ${span} after this check started` : '';
  return { state: 'missing', warning: `Squeal shared results are missing: \`refs/squeal/${sha}\` does not exist${waited}. The queue run did not publish them, so developers' Squeal daemons import the nearest older ref. This does not block the merge.` };
}

module.exports = { squealRefWarning };
