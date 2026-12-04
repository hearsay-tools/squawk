# Real-time events (SSE and WebSocket topics)

Single-socket ownership and server lifecycle sourcing are enforced by `cez/live-transport-outside-owner` and `packages/cezar/src/runs/emitter-guard.test.ts` (`ADR 0068`).

## Irreducible rules

- **Transport & proxy failover:** Transport follows what connects, not local vs remote. Fail over to finite HTTP after `LIVE_CONNECT_ATTEMPTS` (3) so Basic-Auth or buffering proxies never loop forever. Keep `refetchInterval` off live-backed views, and open no live channel before authenticated HTTP bootstrap completes.
- **Single-socket discipline:** New live features subscribe to topics on the shared topic socket (`packages/web/src/api/topic-socket.ts`) or workspace SSE (`packages/web/src/api/global-events.tsx`); live preview binary JPEG (`preview-socket.ts`) is the sole separate WebSocket exception.
- **Subscription hygiene:** Publishers are demand-driven (0->1 start, 1->0 stop), emit an initial snapshot before live deltas, subscribe at demand scope (session-global once at root, never per reader), always return an unsubscribe function, and publish only on actual change. Topics are workspace-level, never `/api/v1/p/:projectId`.
- **WebSocket security boundary:** WebSockets have no CORS. `loopbackReadable` defaults to `false` (only `health` is loopback-readable), and loopback-readable topics may carry only data safe for any local webpage. Remote upgrade checks rely on the reverse proxy preserving the public `Host` header.
- **Cache write throttling:** Keep workspace runs-index cache writes coalesced (<= 250 ms cadence) to avoid frame storms under high event rates.
