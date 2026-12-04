---
name: auto-merge
description: Auto-merge gate scripts for pull requests into `main`.
---

# Auto-merge

- Check eligibility: `node .ai/skills/auto-merge/check.mjs --title "<PR title>"`
- Check arming readiness on head `<sha>`: `node .ai/skills/auto-merge/arm-check.mjs --pr <n> --head <sha>`
- Mark review rounds: `node .github/scripts/pre-pr-review.cjs <open|blocked|clean> --pr <n>`
- Arm with `gh pr merge --auto` (no `--squash`); disable before pushing (`gh pr merge --disable-auto`). Never dequeue another actor's merge-queue entry.
