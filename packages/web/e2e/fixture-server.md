# Spec-owned fixture servers

Startup counts are checked statically by `packages/web/src/test/fixture-server-start.test.ts`; helper lifecycle and process-group teardown are covered by `packages/web/src/test/fixture-server-stop.test.ts`. Spec conventions:

- Use `--port 0` for the first start (never hardcode a port). For a same-origin restart, reuse the assigned port and pass the original URL as `expectedOrigin` to `waitForFixtureServer`.
- Start via `spawnFixtureServer`, wait for readiness via `waitForFixtureServer`, and tear down via `stopFixtureServer` in `afterAll` / `finally` (ends the full process group).
- Declare `// fixture-server starts: N` immediately after imports so the static guard verifies every startup site matches its declared count.
- A spec that registers its own repositories starts its server with `startProjectsFixture` (`projects-fixture.ts`). Never register them in the shared server: it can still prepare a repository while the teardown deletes it (hearsay-tools/squawk#5699).
