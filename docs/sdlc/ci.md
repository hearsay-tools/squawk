# CI and local validation

CI workflow definitions live in `.github/workflows/ci.yml` and `.github/scripts/*.cjs`.
- Pre-PR gate: `npm run prepr`
- Full local browser E2E (4 lanes, never run in CI): `npm run test:e2e:local`
