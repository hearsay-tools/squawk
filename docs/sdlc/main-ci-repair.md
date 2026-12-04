# Main CI repair policy

Workflows (`report-workflow-failure.yml`, `main-ci-escalation.yml`, `report-queue-flakes.yml`) and scripts own failure detection and issue filing. This file holds only repair-task judgment rules.

## Repair rules

- **One combined PR per summary:** Fix every confirmed root cause listed in the `main-ci-summary` issue in one PR rather than fragmenting fixes.
- **Competing work:** If another open PR or active task already addresses the same failure, stop and ask the owner instead of duplicating work.
- **Never weaken gates:** Never skip, quarantine, loosen timeouts blindly, or merge without authority to turn `main` green.
- **Closing resolved reports:** Close a `main-ci-summary` or `flaky-test` report only when current `main` has a green run of the failing job after the fix merged (or the report is superseded by a confirmed duplicate/obsolete workflow).
