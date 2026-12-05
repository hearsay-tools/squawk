# Spec-owned fixture servers

Enforced by `packages/web/src/test/fixture-server-start.test.ts` and `packages/web/src/test/fixture-server-stop.test.ts`.

- Use `--port 0` for the first start (never hardcode a port). For a same-origin restart, reuse the assigned port and pass the original URL as `expectedOrigin` to `waitForFixtureServer`.
- Start via `spawnFixtureServer`, wait for readiness via `waitForFixtureServer`, and tear down via `stopFixtureServer` in `afterAll` / `finally` (ends the full process group).
- Declare `// fixture-server starts: N` immediately after imports so the static guard verifies every startup site matches its declared count.
