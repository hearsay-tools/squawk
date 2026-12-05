---
name: campaign
description: Orchestrate a batch or epic of parallel worker PRs with hot-file collision checks, review rounds, landing gates, and safe teardown checkpoints.
---

# Campaign orchestration

## Core loop
Admit scoped items -> Schedule (default max 4 concurrent workers, 1-min stagger) -> Dispatch isolated workers -> Review -> Land via `land-pr` -> Integrated acceptance on `main` -> Release/Refill -> Close. Coordinator owns tracker claims (`in-progress` + assignee) and maintains a durable campaign journal (worker IDs, baselines, reviewed heads, PR numbers, and integrated acceptance results); reconcile the journal against live git/GitHub/worker state before resuming or dispatching so paid work is never redispatched or closed prematurely.

## Hot-file collision & scheduling
- Before opening a PR for any ready branch — not only items expected to share files — the coordinator verifies its patch and semantic overlap against active branches and `main`.
- Two queued items touching the same file may run/release together only after checking: (1) path collision, (2) disposable-clone trial rebase onto base, (3) `git diff --unified=0` hunk interval intersection, and (4) semantic dependency check.
- Priority / predecessor order when two items touch the same file: an existing open PR takes predecessor priority over a later schedule slot.
- **Never rebase a live worker's branch.** Wait for it to settle or schedule the successor after it lands.

## Teardown & checkpoints
- Order: settle -> collect -> copy required ignored artifacts (e.g. `.ai/qa/` reports/proof) -> checkpoint (if unmerged/dirty) -> destroy.
- Before every `hsq worker destroy` — including clean, merged workers — copy any required reports or proof from ignored paths (such as `.ai/qa/`), because `hsq worker destroy` excludes ignored files from its work check and deletes them with the worktree.
- Before running `hsq worker destroy` on any worker with unmerged local commits or dirty files, create and verify a checkpoint: save a git ref (`git update-ref`), `git bundle create`, separate staged (`git diff --cached --binary`) and unstaged (`git diff --binary`) patches, and a `tar` of untracked files, then verify restore in a temporary clone and confirm the restored state matches the worker. Retain checkpoints until owner disposition.
- Delete remote branches only for merged PRs. Confirm process cwd and argv before killing any suspected orphan process.

## Epic mode & review rules
- Separate planner from phase coordinator; `squawk_ask` is non-relayable, so only the root actor asks the owner.
- Cleanup PRs are behavior-neutral (verbatim moves; never drop doc comments or pad lines; boundary mutants are never equivalent).
- Feature PRs require preserved guarantees, shipped-default safety per slice, and required case tables.
