# Follow an auto-merge PR until it merges

Use this file for a PR you opened with the `auto-merge` label, right after you open
it, before each push to it, and after each push, CI result, review round and
draft/ready change. For a non-qualifying PR the owner explicitly approved for
arming without the `auto-merge` label, follow
[Owner-approved arming of a non-qualifying PR](../SKILL.md#owner-approved-arming-of-a-non-qualifying-pr)
and reuse the GraphQL confirmation, dequeue, and Standing PR Watch rules below
without adding the label.

## Squash, always

Every merge into `main` is a squash. The merge queue on `main` sets that
method, so pass no strategy flag: `gh pr merge` with `--squash` prints
`! The merge strategy for main is set by the merge queue`. That line is a
warning, not a refusal. The repository also allows merge commits and rebase.
One commit per PR, titled `<PR title> (#<n>)`, lets the owner trace a
dev-channel problem to its PR and revert it with one `git revert`.

When `gh` answers `--merge, --rebase, or --squash required`, the base has no
merge queue: run the same command again with `--squash`.

## Act on the PR's state

Follow the PR as usual: wait for CI, fix failures, answer review threads. Open
the PR ready. The readiness workflow never changes draft state; it moves the
board card only. Read
`gh pr view <n> --json state,isDraft,autoMergeRequest,headRefOid,labels`.
Read queue membership separately with GraphQL (the `gh pr view --json` field list
does not include it):

```bash
gh api graphql -f owner='<owner>' -f repo='<repo>' -F number=<n> -f query='query($owner:String!,$repo:String!,$number:Int!){repository(owner:$owner,name:$repo){pullRequest(number:$number){id state mergedAt headRefOid isInMergeQueue mergeQueueEntry{state} autoMergeRequest{enabledAt}}}}' --jq '.data.repository.pullRequest'
```

This query also confirms a merge command. After `gh pr merge`, run it before
you register a merge wait. When `state` is `MERGED` with `mergedAt` set, the PR
merged directly (a base with no queue): report the merge and open no wait.
Otherwise the command took effect when `headRefOid` is the head you merged and
either `isInMergeQueue` is true or `autoMergeRequest` is set. `mergeQueueEntry` has its own head commit: the queue's merge-group
commit, not the PR head, so do not compare it. Then register the
wait. `gh` output alone does not decide it: a warning line, or `already
queued to merge`, can come with a queued PR. When neither holds, read the
command's error and act on it.

`gh pr merge <n> --disable-auto` clears the auto-merge request only: a PR
already in the merge queue stays queued and still merges when its checks
pass. When a step must stop the merge, dequeue the PR with its node `id`
from the query above. The answer carries the PR's `isInMergeQueue`; read
the query again and continue only after it is false:

```bash
gh api graphql -f id='<PR node id>' -f query='mutation($id: ID!){dequeuePullRequest(input:{id:$id}){mergeQueueEntry{state pullRequest{isInMergeQueue}}}}'
```

Dequeue only an entry you caused: in this task you armed
`gh pr merge --auto` for the PR's current head, and the entry came from that
request. The entry stays yours after you turn the request off with
`--disable-auto`, as every stop below does before it dequeues. The label does
not prove it, and neither does the actor, because agents and the owner can use
the same account. When the PR is queued and you did not arm its current head,
the owner queued it: do not dequeue it and do not push.
Follow [The merge queue is not yours](../SKILL.md#the-merge-queue-is-not-yours).

Act on the first row that matches:

| State | Action |
| --- | --- |
| `MERGED` | Finished. |
| No `auto-merge` label (on a PR opened with it) | The owner took the PR back. If `autoMergeRequest` is set, turn the request off first: `gh pr merge <n> --disable-auto`. Read `isInMergeQueue` on its own, because a queued PR can have a null `autoMergeRequest`: when it is true and you armed the current head, dequeue the PR as above; an entry you did not arm stays. Then follow it as an ordinary PR. |
| A push is about to happen | Do not arm on this visit. If auto-merge is armed, turn it off first: `gh pr merge <n> --disable-auto`; an armed request never carries across a push. When `isInMergeQueue` is true, GitHub refuses the push with `GH006`: dequeue the PR as above only when you armed its current head; otherwise the owner queued it, so do not push. Push, then act on this table again for the new head. |
| New head, title or body since your last decision | Run the decision in [`.ai/skills/auto-merge/SKILL.md`](../SKILL.md) again, on the PR head, not on your checkout: `git fetch origin main pull/<n>/head`, then `TITLE=$(gh pr view <n> --repo hearsay-tools/squawk --json title -q .title); gh pr view <n> --repo hearsay-tools/squawk --json body -q .body > "$TMPDIR/pr-body.md"; node .ai/skills/auto-merge/check.mjs --title "$TITLE" --body-file "$TMPDIR/pr-body.md" --head <headRefOid>` (`--base` defaults to `origin/main` and resolves through `git merge-base <base> <head>`). On `DOES NOT QUALIFY`, leave auto-merge. A request left armed across the new head does not carry: turn it off (`gh pr merge <n> --disable-auto`) and arm it again only as the `autoMergeRequest is null` row says. |
| `isInMergeQueue` is true | A reviewer round on this head with a finding scored 5 or more, or a review thread that opens on this head, takes the request off (`gh pr merge <n> --disable-auto`) and dequeues the PR when you armed this head; an entry you did not arm is the owner's, as above. Then fix and push, or answer the thread, as the rows below say, and arm again only when `arm-check.mjs` prints `ARM`. Otherwise the merge is pending. Keep following it with a Standing PR Watch (`watch: { wake_on: ["merge_blocked", "feedback", "conflict"] }`); a null `autoMergeRequest` does not mean it needs another merge command. |
| `autoMergeRequest` is null | Arm it only when the precondition of [`.ai/skills/auto-merge/SKILL.md`](../SKILL.md) holds for this head: the reviewer round has no finding scored 5 or more, and `node .ai/skills/auto-merge/arm-check.mjs --pr <n> --head <headRefOid>` prints `ARM <headRefOid>`, where `<headRefOid>` is the head the reviewer round and the decision covered. On `WAIT`, a review app can still post on this head: register a 5-minute timer wait, then run the check again. On `DO NOT ARM`, answer each open thread, then run the check again. Then run `gh pr merge <n> --auto --match-head-commit <headRefOid>`: the request arms only the head the precondition was checked on. Confirm the request with the query above before you open the merge wait. When the check reports another head, start this table again for it. When the command reports the head moved, start this table again for the new head. When GitHub refuses because the PR is a draft, leave it as a draft and tell the owner it needs promotion: no workflow promotes a draft, including one a saved automation opened. When GitHub answers that the PR is in clean status, merge it now: `gh pr merge <n> --match-head-commit <headRefOid>`, then confirm it with the query above. |
| `autoMergeRequest` is set | A later reviewer round on this head with a finding scored 5 or more takes the request off: `gh pr merge <n> --disable-auto`. Fix, push, and arm again for the new head. A review thread that opens on this head takes it off too, because queue admission would remove the PR: answer the thread, and arm again only when `arm-check.mjs` prints `ARM`. Otherwise wait for the next event. |

After requesting a merge, keep responsibility for the PR and register a Standing PR Watch:

```json
{ "kind": "pr", "pr": "<PR URL>", "watch": { "wake_on": ["merge_blocked", "feedback", "conflict"] } }
```

End the turn to park. `merged` confirms success. `blocked` reports a conflict or
that neither queue membership nor enabled auto-merge remains; inspect its current
state and any removal reason before taking action under the existing merge rules.
Do not re-enqueue merely because a wait woke. A `deadline` or `error` leaves the
merge unresolved: inspect and register another wait, or hand responsibility to the
human. Queue admission is not completion.

An agent whose work only depends on another PR merging uses `until: "merge"`
with `wake_on_conflict: false`; queue removals do not wake it. When this PR is still
a draft, follow its checks or use a short timer rather than supervising a merge
that has not been requested.

**Done when** the state is `MERGED`, or you left auto-merge.

## While the PR is open

- Leave every review thread for the reviewer to resolve. Fix the code and push:
  the reviewer resolves a thread it judges Addressed. When you disagree with a
  finding, reply with your reason and continue the discussion with the reviewer.
  Codex cannot resolve its own thread. After pushing the fix, wait for any running
  Codex head review to finish; do not request another full review just to ask.
  Run `node .github/scripts/resolve-codex-thread.cjs --question` and post its stdout
  (`@codex, is this addressed?`) verbatim as its own standalone reply, separate from
  the fix explanation. A clean review receipt is not a fix confirmation, even when
  it names the current head. After a receipt, retry the question once after the head
  review finishes; without confirmation, leave resolution to the owner. With merge
  authority and an explicit fix confirmation, resolve the thread with the helper
  ([Review apps](../../../../docs/sdlc/ci.md#review-apps)). Record the answer's link
  in the PR body. Other apps' threads and acknowledged accepted limits stay for
  the owner to resolve.
  When a post-local review app posts threads after the local pre-PR review on
  that head is already clean, a fix-only round for those threads reviews only
  the fix commit (and affected behavior) against the last reviewed SHA and does
  not restart the never-list round count unless a thread scores 5 or more.
  After a thread is reopened or resolved by hand, see AGENTS.md § Dev flow bindings, Board.
- Before each push, [record both phases and check publication](../../../../docs/sdlc/worker-delivery.md#record-delivery-evidence). Review fixes can take the PR over +400
  net test lines: prepr then reads the PR body and fails when it has no
  `## Test budget` section. Add the section with `node .github/scripts/pre-pr-review.cjs body --pr <n> --repo hearsay-tools/squawk --file <file>`
  before you push (raw `gh pr edit --body-file` drops an active `pre-pr-review`
  banner). To judge a body as CI would, run
  `node .github/scripts/test-budget.cjs --base origin/main --head HEAD --body-file <file>`
  ([Test line budget](../../../../docs/sdlc/ci.md#test-line-budget)).
- Fix a CI failure at its cause. When a wait or a timeout must change, give the
  reason at the site (`// bound: <reason>`) and list the change under Disclosed.
  List every re-run of a failed job there too.

## Leave auto-merge

Leave when a rule of the decision stops holding, when a review thread stays unresolved after the reviewer answers, or when the owner comments on the PR or asks for
changes:

```bash
gh pr merge <n> --disable-auto
gh pr edit <n> --remove-label auto-merge
```

When the PR sits in the merge queue, dequeue it as this file says above.

Then say in a PR comment which rule or event took the PR back, follow it as an
ordinary PR, and attach the
[owner merge card](../SKILL.md#the-owner-merges-attach-a-card) when it is ready to merge.
