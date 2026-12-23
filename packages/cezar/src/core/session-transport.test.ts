import { Hono } from 'hono';
import { afterEach, describe, expect, it } from 'vitest';
import { isLoopbackSessionUrl } from './session-http.ts';
import { startSessionTransport, type SessionTransport } from './session-transport.ts';

describe('session-transport', () => {
  const transports: SessionTransport[] = [];
  afterEach(async () => {
    for (const transport of transports.splice(0)) await transport.close();
  });

  it('binds 127.0.0.1:0, mounts and unmounts feature routers dynamically without stale routing', async () => {
    const transport = await startSessionTransport();
    transports.push(transport);
    expect(transport.origin).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    expect(isLoopbackSessionUrl(transport.urlFor('/api/v1/delegation'))).toBe(true);

    // Unmounted prefix returns 404.
    const before = await fetch(`${transport.origin}/api/v1/example/ping`);
    expect(before.status).toBe(404);

    // Mounting after an earlier request immediately serves routes on the live listener.
    const routes = new Hono().get('/ping', c => c.json({ ok: true }));
    const mounted = transport.mount('/api/v1/example/', routes);
    expect(mounted.url).toBe(`${transport.origin}/api/v1/example`);
    const live = await fetch(`${mounted.url}/ping`);
    expect(live.status).toBe(200);
    expect(await live.json()).toEqual({ ok: true });

    // Unmounting removes the route; a second unmount is idempotent.
    mounted.unmount();
    mounted.unmount();
    const after = await fetch(`${mounted.url}/ping`);
    expect(after.status).toBe(404);
  });

  it('serves multiple mounted prefixes independently and clears routes on close', async () => {
    const transport = await startSessionTransport();
    transports.push(transport);
    const first = transport.mount('/api/v1/one', new Hono().get('/id', c => c.text('one')));
    const second = transport.mount('/api/v1/two', new Hono().get('/id', c => c.text('two')));
    expect(await (await fetch(`${first.url}/id`)).text()).toBe('one');
    expect(await (await fetch(`${second.url}/id`)).text()).toBe('two');
    await transport.close();
    await transport.close();
    expect(() => transport.mount('/api/v1/three', new Hono())).toThrow(/closed/);
  });

  it('rejects non-root mount prefixes and validates loopback session URLs', async () => {
    const transport = await startSessionTransport();
    transports.push(transport);
    expect(() => transport.mount('api/v1/bad', new Hono())).toThrow(/must start with '\/'/);
    expect(isLoopbackSessionUrl(undefined)).toBe(false);
    expect(isLoopbackSessionUrl('http://localhost:1234/api/v1/delegation')).toBe(false);
    expect(isLoopbackSessionUrl('https://127.0.0.1:1234/api/v1/delegation')).toBe(false);
    expect(isLoopbackSessionUrl('http://127.0.0.1:1234/api/v1/delegation?x=1')).toBe(false);
    expect(isLoopbackSessionUrl('http://127.0.0.1:1234/api/v1/delegation')).toBe(true);
  });
});
