# Spec-owned fixture servers

Enforced by `packages/web/src/test/fixture-server-start.test.ts` and `packages/web/src/test/fixture-server-stop.test.ts`.

- Always bind `--port 0` (never hardcode a port).
- Start via `spawnFixtureServer`, wait for readiness via `waitForFixtureServer`, and tear down via `stopFixtureServer` in `afterAll` / `finally` (ends the full process group).
- Declare `// fixture-server starts: N` immediately after imports so the static guard verifies every startup site matches its declared count.
