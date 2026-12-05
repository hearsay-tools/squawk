---
name: check-code-quality
description: Measure complexity and CRAP for a requested JavaScript or TypeScript file, function or module, or check changed functions' complexity before a pull request opens.
---

# Check code quality

- **Measure requested code:** Run `squeal code <path> --json` (and `squeal status --wait 60000 <path>` when coverage is stale). Report as `file:function | complexity | CRAP`, noting missing coverage as a measurement limit rather than a failure. Do not edit code or file issues unless asked.
- **Before a PR:** Commit changes first (the complexity gate reads `HEAD`), then run `npm run prepr` (runs `.ai/skills/check-code-quality/scripts/complexity-gate.mjs --base origin/main --head HEAD`; limit 20; CRAP is reported in CI without blocking). Do not extract helpers solely to hide decision points, never apply `baseline-growth` yourself, and record the verdict line in the PR body.
- **Coverage exclusions:** Add entries to `squeal.config.json` `coverage.exclude` only for files whose coverage cannot be measured in-process (such as manual probes, `test-env-lease.mjs`, or child-process-only native mocks), following the existing config conventions and never to hide a score; otherwise export pure helpers for unit tests.
