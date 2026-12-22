/** Session prompt guidance appended when `autoMergePr: true` is enabled on the task
 *  (spec `.ai/specs/2026-12-09-standing-pr-watch.md` §8, hearsay-tools/squawk#5190). */
export const AUTO_MERGE_PR_GUIDANCE = [
  '## Auto-merge PR',
  'Auto-merge is enabled for this task. After you open a pull request, supervise it with a standing PR watch (`squawk_wait` with `kind: "pr"` and `watch: { wake_on: [...] }`) until checks pass, review feedback is addressed, and merge is in flight (merge queue or GitHub auto-merge), or until the PR is ready for Squawk to merge.',
  'While a standing PR watch has merge in flight (`isInMergeQueue` or `autoMergeEnabled`), calling `squawk_done` parks the task in Pending Finish and completes it automatically when the PR merges. If the PR is blocked or closed before merging, Squawk wakes you to fix it.',
].join('\n');

export const guidance = {
  timeout: 'The deadline in seconds. kind "pr": 1–7200, default 1800; a standing watch (`watch`) never wakes on it and ends only on a trigger, merge, close, error or its 7-day limit. kind "request": 1–7200, default 600 (the default shown is the pr one). kind "process": 1–7200, default 1800.',
  waitTrigger: 'load when you are waiting on CI for a PR or on a background job you started, or want to re-check something later; end your turn after it answers.',
  actionTrigger: 'load when the user must do something themselves, such as merge a pull request or do a manual step: attach a card for it, or clear one.',
  wait: `a pull request's checks, merge, or standing watch (kind "pr"), `,
  standing: `For a PR you own, pass \`watch: { wake_on, checks?, seen? }\` to maintain one standing PR watch per PR across turns without holding conversation input or a watcher slot; call again on the same PR to update \`wake_on\` or acknowledge \`seen\`, and call \`squawk_cancel_wait\` to withdraw it. `,
  checks: `A checks wait waits on the checks GitHub requires for the PR (checks "required", the default; every check when none is required) or on every check (checks "all"); its result names the checks it left out that are not done. A checks wait wakes with "stuck" when it has observed a check as queued for at least 15 minutes; its result names the checks, queued minutes and recovery. It ends "startup_failure" when a workflow run on the head created no job. A checks observation is not merge approval; only a PR wait's "merged" outcome means the PR merged. `,
  action: `For a pull request the user must merge, wait with squawk_wait until it is ready to merge, then use kind "merge_pr" with payload { "prNumber": <number>, "expectedHeadSha": "<full head SHA>", "brief": { "summary": "<one sentence: what the change does for the user>", "decide": ["<what the user must judge>"], "verified": [{ "how": "<how you checked it>", "href": "<link to the proof>" }], "risk": { "level": "low" | "medium" | "high", "why": "<why>" }, "breaking": "<what breaks>", "findings": ["<open review finding>"], "followUps": ["<left for later>"] } } ("prUrl" may replace "prNumber"; without "branch" the card takes the branch from the pull request). Fill "brief" so the user can decide in a minute. "summary", one "verified" item and "expectedHeadSha", the head the brief describes, are required; leave out what does not apply. Without "decide" the card says that there is nothing to decide, and the user can merge with one click. Squawk adds checks, size, areas, reviews and threads: do not repeat them. Name a finding or a follow-up with its link or owner/repo#N: the card makes both a link. Put longer reasoning in context: it is folded. The card is refused while the pull request cannot merge (a pending or failing check, a conflict, a draft), and the error names the reason; when only optional checks do not pass and they do not matter, add "requirePassingChecks": false to the payload so the card follows the checks GitHub requires. The card gives the user a Merge button. Squawk clears it when the pull request merges, or when two reads in a row find that it can no longer merge. For any other step `,
  handoffCard: `kind "merge_pr" for a pull request they must merge, kind "manual" for any other step. A sentence in your message is not enough: the task list shows cards, not your text. A card asks the user to act now, so attach it only when they can: a merge_pr card when the pull request is ready to merge, not while its checks run.`,
  handoffWait: `kind "pr" for a pull request's checks or its merge, or `,
  cardKind: `merge_pr`,
  autoMerge: AUTO_MERGE_PR_GUIDANCE,
};

export const prInputHelp = {
  description: '"pr" waits for a GitHub pull request: a standing watch (`watch`), or one-shot checks/merge (`until`)',
  fields: {
    pr: 'kind "pr": the HTTPS pull request URL.',
    until: 'kind "pr" (one-shot): "checks" (default) watches checks; "merge" waits for merge or closure and ignores queue removal. For standing PR supervision (checks, feedback, merge blocks, conflicts, head changes), pass `watch` instead. Only "merged" confirms success.',
    wake_on_conflict: 'kind "pr" (one-shot): Default true for "checks" and "merge". Set false when your work depends on another PR merging and you want to ignore its conflicts. With "checks", a conflicting PR may have no checks, ending as no_checks or deadline.',
    checks: 'kind "pr" with until "checks" (one-shot; for standing watch use `watch.checks`): "required" (default) waits on the checks GitHub requires for this PR (branch protection or rulesets) and takes the outcome from them; with no required check on the PR it waits on every check, and the result says so. A check the base branch requires that has not started on the head keeps either mode waiting. "all" waits on every check. The result names each check outside the scope that is still pending or failed.',
    head_sha: 'kind "pr": optional. Right after you push, pass the pushed commit (`git rev-parse HEAD`): the wait watches it while GitHub still shows the previous head, for up to 60 seconds.',
    watch: 'kind "pr": Standing PR Watch upsert (`{ wake_on, checks?, seen? }`). Maintains one chained poll-only watch per (task, PR) across turns without holding conversation input, an agent slot past idle timeout, or a CI watcher permit. `wake_on` accepts any non-empty unique subset of "checks_settled", "check_failed", "feedback", "merge_blocked", "conflict", "head_changed" ("merged" and "closed" are always active and end the watch). Pass `seen` with the delivered snapshot `cursor` token (and/or comma-separated node IDs of replies/comments you posted) to acknowledge feedback.',
  },
};
