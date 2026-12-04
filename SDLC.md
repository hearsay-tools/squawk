# Software delivery process

Labels, claims, QA gate and merge authority for `hearsay-tools/squawk`.

## Labels

Apply only labels shown by `gh label list -R hearsay-tools/squawk --limit 1000`. Never create a label; the maintainer owns the label set.

## QA gate

**A PR carrying `needs-qa` must not merge until it also carries `qa-approved`, even when CI and queue admission are green.**

- Apply `needs-qa` to cockpit UI changes, new features and user-facing behavior.
- `skip-qa` is the opt-out for docs-only, dependency-only, CI-only and similar non-user-facing changes. Never combine `skip-qa` with `needs-qa`.
- The QA tester exercises the affected flow and records the result before applying `qa-approved` (honoring any owner QA requirement).
- Self-QA exception (when no separate QA reviewer has capacity): run the PR, exercise the flow, attach a screenshot or written account of actions and observed result, and apply both `qa-approved` and `qa-self-verified`. No evidence, no `qa-approved`.

## Claim protocol

Respect existing ownership before changing an issue or PR ([.ai/trackers/github.md § Conventions](.ai/trackers/github.md#conventions): assignee, `in-progress` label, claim comment). In a campaign, the coordinator owns claims. Release on success or failure. Never merge a PR with an active `in-progress` claim.

## Merge authority

The owner merges unless the task grants explicit merge permission or the PR qualifies under [auto-merge](.ai/skills/auto-merge/SKILL.md). An owner-review request keeps the owner gate. Use [land-pr](.ai/skills/land-pr/SKILL.md) to verify scope, reviewed head, CI, review, QA and main CI before landing. Queue admission is not a merge: observe GitHub's merged state and verify the integrated result.
