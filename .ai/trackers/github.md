# Tracker: GitHub (`gh`)

Repo-specific GitHub conventions for `hearsay-tools/squawk` (always pass `-R hearsay-tools/squawk` when targeting explicitly). Standard `gh` CLI commands are not restated here.

## Conventions

- **Citations:** Never write bare `#N`; use `hearsay-tools/squawk#N` or `open-mercato/cezar#N` (`AGENTS.md`).
- **PR links:** Use `Closes hearsay-tools/squawk#<number>` for issues the PR completes.
- **Multiline bodies:** Pass `--body-file <path>` (or `-F -`), never raw unescaped inline strings.
- **Labels:** Never create labels (`SDLC.md`). Verify label names against `gh label list -R hearsay-tools/squawk --limit 1000`.
- **Claim protocol:** Claim an issue/PR by assigning yourself, adding `in-progress`, and posting a claim comment (`🤖 Claimed by ...`). Release on completion or failure. Never merge a PR while `in-progress` is present.
- **Branch protection fallback:** If `GET /branches/main/protection` returns 404 (rulesets-only repo), read required checks from `gh pr checks <pr> --json name,state,bucket`.

## Merge queue (`merge-pr`)

- GitHub's merge queue sets the merge method; pass `--match-head-commit <sha>` to avoid racing pushes, never pass `--admin`.
- Queue admission is not a merge: observe `mergedAt != null` (`gh pr view <pr> --json state,mergedAt`).

## Image evidence

Use `hsq artifact publish <path>` for task review or upload via GitHub's issue/PR attachment flow. Never commit temporary verification screenshots into `main`.
