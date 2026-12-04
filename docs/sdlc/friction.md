# Friction intake and handling

Findings go to the [friction inbox](#friction-inbox) first; only owner-approved items from the daily digest become `friction` issues routed by `.github/scripts/friction-policy.cjs`. A routing label never grants blanket approval of new behavior.

## Friction inbox

### Recording a finding

Write one finding to a file and post it from the repository root:

```sh
node .github/scripts/friction-inbox.cjs post finding.md
```

Use this format (the script refuses a missing `Destination`):

```markdown
**Destination:** project | sdlc | squeal
**Type:** Undocumented knowledge | Long path | Architecture deviation | SDLC gap
**Cost:** about 20 min, 3 retries
**What happened:** one line with concrete evidence (command, run, or review thread).
**Proposed fix:** the concrete change.
**Source:** task 6ce6ae5a, PR hearsay-tools/cezarion#1234
```

`Destination`: `project` for this repo, `sdlc` for an `apptension-sdlc` skill, `squeal` for Squeal. Record every finding (including small or tracked ones) so the digest counts recurrences. Never include credentials or private config values.

### The daily digest

`Friction — daily digest` reviews every unreviewed inbox issue dated before today (`!friction-inbox-reviewed`), groups findings plus carried-forward watch/Act items by root cause, verifies every claim against current `main`, and assigns one verdict:

| Verdict | When |
| --- | --- |
| Act | Lost > 30 min in one run, gave a wrong result, occurred in >= 2 runs, or holds an unfixed `came back` finding |
| Watch | First occurrence below the Act bar; carried forward with count and first-seen date |
| Drop | Already fixed/tracked/superseded/obsolete, expected behavior, or watch item quiet for 30 days |

- **Verification on `main`:** Never trust a report claim unverified. Name the verifying command and commit SHA, check `git log --oneline --since=<date> origin/main -- <paths>`, verify Squeal selections with `squeal status --wait 60000 --json <path>` (`"complete": true`), mark unverified CI selections or recipes `"unverified"`, match merge-queue removals against job timestamps, and list satisfied open issues as `"Close? (satisfied by <PR>)"` without closing them.
- **14-day fix check:** For each digest-filed issue closed in the last 30 days, check whether findings dated within 14 days after merge share its root cause or come from its new mechanism (ignore findings from pre-merge builds). Mark `came back` or `quiet since <merge date>`.
- **Ranking & pruning:** Prune carried-forward Act groups before ranking, track external **Owner actions**, list obsolete/duplicated doc rules backed by evidence, rank Act groups by `total minutes lost x runs`, and recommend at most 5 per digest. Present the digest via an interactive report + `cezar_ask` for owner decisions, then append a `Decisions` section on the reviewed inbox issue.

## Handling automations

Routing rules and prompts live in `.github/scripts/friction-policy.cjs`:
- `friction-auto` / `friction-guarded`: bounded implementation tasks; must re-verify scope and evidence before editing.
- `friction-design`: always enters `/dev-flow` Design Track even for small fixes, probes live behavior when relevant, and pauses for owner design approval before Continue.

## Where a new agent rule goes

First ask whether code, a type, a lint, or a test can eliminate the rule. Write prose only for what automated checks cannot catch, or as a temporary workaround tagged at line end with `<!-- until: <owner>/<repo>#<n> -->` (tracked by `workaround-expiry.yml`).

`AGENTS.md` loads on every turn; put every rule in the narrowest doc its tasks already read:

| The rule governs | Put it in |
| --- | --- |
| One code area | Matching `docs/areas/<area>.md` |
| Runners, event protocol, parity | `AGENT_PROTOCOL.md` or `docs/areas/runners.md` |
| Changing working behavior / case tables / reader sweeps | `CODE_REVIEW.md` and `.ai/specs/TEMPLATE.md` |
| Tests, Squeal, CI, lints | `AGENTS.md § Validation`, `docs/sdlc/ci.md`, `docs/sdlc/lint.md` |
| Browser E2E | `packages/web/e2e/README.md` |
| Regression proofs | `docs/sdlc/regression-proof.md` |
| Labels, claims, QA, merge authority | `SDLC.md` |
| Work every task does | `AGENTS.md` (and keep within `.github/agents-md.baseline.json`) |
