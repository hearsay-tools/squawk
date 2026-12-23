// Drain shim for in-flight PR CI runs started before test-budget removal.
// Pre-merge `pull_request` runs execute `git show refs/remotes/origin/main:.github/scripts/test-budget.cjs`
// and call `checkPullRequest`. Keep this no-op until those runs drain, then delete it together
// with its `.ai/sdlc/overlay.yaml` entry and the GitHub `test-budget` label.
async function checkPullRequest({ core } = {}) {
  core?.info?.('Test line budget gate has been removed; skipping legacy check.');
}

module.exports = { checkPullRequest };
