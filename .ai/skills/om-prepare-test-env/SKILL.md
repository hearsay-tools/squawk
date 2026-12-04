---
name: om-prepare-test-env
description: Prepare this repository's test environment and built Squawk server for verification.
---

# Repository test-environment notes

- Launch the built server via `.ai/scripts/test-env-up.sh` (detached `nohup`, stdin closed, builds into ignored `.ai/qa/build/cezar` via `pnpm install --frozen-lockfile && sh .ai/scripts/build-e2e.sh`, includes `packages/contract/src` in fingerprint, checks `node_modules/zod/package.json`, never requires `packages/api-client/dist`).
- For locked-model QA, run `sh .ai/scripts/test-env-up.sh --force --server-env=CEZ_AGENT_MODELS_LOCKED=1`.
