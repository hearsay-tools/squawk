import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { makeRunRecord } from '@open-mercato/cezar-contract/test-factories.testkit';
import { runMessageCommand } from './cli.ts';
import { runWorkerCommand } from '../workers/cli.ts';

const env = { HSQ_DELEGATION_URL: 'http://127.0.0.1:12345/api/v1/delegation', HSQ_DELEGATION_TOKEN: 'a'.repeat(43) };
describe('message CLI transport effects', () => {
  let output: ReturnType<typeof vi.spyOn>;
  beforeEach(() => { output = vi.spyOn(console, 'log').mockImplementation(() => {}); });
  afterEach(() => vi.restoreAllMocks());
  const json = () => JSON.parse(String(output.mock.calls.at(-1)?.[0]));
  const argsFor = (verb: string, id: string) => [verb, randomUUID(), 'message', '--id', id,
    ...(['reply', 'follow-up'].includes(verb) ? ['--request-id', randomUUID()] : [])];

  for (const verb of ['request', 'progress', 'follow-up', 'reply']) {
    it.each(['lost', 'invalid-json', 'invalid-receipt'])(`reports unknown acceptance for ${verb} after a %s response without resending`, async failure => {
      const id = randomUUID();
      const args = argsFor(verb, id);
      const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
        if (failure === 'lost') throw Error('response lost');
        return new Response(failure === 'invalid-json' ? '{' : JSON.stringify({ secret: 'invalid' }));
      });
      expect(await runMessageCommand(args, env)).toBe(1);
      expect(fetch).toHaveBeenCalledTimes(1);
      expect(JSON.parse(String(fetch.mock.calls[0]?.[1]?.body)).id).toBe(id);
      expect(json()).toMatchObject({ code: 'unavailable_transport', error: 'Delegation transport failed or returned an invalid response', effect: 'unknown', messageId: id });
      expect(json().instruction).toContain(`--id ${id}`);
      expect(json().instruction).toMatch(/exact same command/i);
      expect(json().instruction).toMatch(/unchanged/i);
    });
  }
  it.each(['request', 'progress', 'follow-up', 'reply'])('does not claim unknown acceptance before %s dispatch', async verb => {
    const fetch = vi.spyOn(globalThis, 'fetch');
    const args = argsFor(verb, randomUUID());
    expect(await runMessageCommand(args, {})).toBe(1);
    expect(json()).toEqual({ code: 'unavailable_transport', error: 'Delegation session is unavailable' });
    expect(await runMessageCommand(argsFor(verb, 'not-a-uuid'), env)).toBe(1);
    expect(json()).toMatchObject({ code: 'invalid_input' });
    expect(json()).not.toHaveProperty('effect');
    expect(fetch).not.toHaveBeenCalled();
  });
  it('preserves a valid service rejection without uncertain acceptance', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({ code: 'incompatible_state', error: 'Cannot reply to your own request' }), { status: 409 }));
    expect(await runMessageCommand(argsFor('reply', randomUUID()), env)).toBe(1);
    expect(json()).toEqual({ code: 'incompatible_state', error: 'Cannot reply to your own request' });
  });
  it('keeps unrelated transport errors unchanged', async () => {
    const fetch = vi.spyOn(globalThis, 'fetch').mockRejectedValue(Error('response lost'));
    expect(await runWorkerCommand(['inspect', randomUUID()], env)).toBe(1);
    expect(json()).toEqual({ code: 'unavailable_transport', error: 'Delegation transport failed or returned an invalid response' });
    expect(await runMessageCommand(['conversation', randomUUID()], env)).toBe(1);
    expect(json()).not.toHaveProperty('effect');
    expect(fetch).toHaveBeenCalledTimes(2);
  });
});

describe('worker CLI transport effects', () => {
  let output: ReturnType<typeof vi.spyOn>;
  beforeEach(() => { output = vi.spyOn(console, 'log').mockImplementation(() => {}); });
  afterEach(() => vi.restoreAllMocks());
  const json = () => JSON.parse(String(output.mock.calls.at(-1)?.[0]));
  const lostAfterEffect = (answer: unknown) => {
    let calls = 0;
    return vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
      calls += 1;
      if (calls === 1) throw Error('response lost after the side effect');
      return new Response(JSON.stringify(answer), { status: 201 });
    });
  };

  it('resolves a nested address for the requested grant and sends only the UUID to the worker route', async () => {
    const workerId = randomUUID();
    const fetch = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(Response.json({ id: workerId }))
      .mockResolvedValueOnce(Response.json({ continued: true }));
    expect(await runWorkerCommand(['resume', '@3529.2.1', 'continue'], env)).toBe(0);
    expect(fetch.mock.calls.map(([url]) => String(url))).toEqual([
      'http://127.0.0.1:12345/api/v1/runs/3529.2.1/resolve?operation=continue',
      `http://127.0.0.1:12345/api/v1/runs/${workerId}/continue`,
    ]);
    expect(json()).toEqual({ workerId, continued: true });
  });

  it('never sends a destroy when address resolution fails', async () => {
    const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(Response.json({ id: '0814' }));
    expect(await runWorkerCommand(['destroy', '0814'], env)).toBe(1);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(json()).toMatchObject({ code: 'unavailable_transport' });
    expect(json()).not.toHaveProperty('effect');
  });

  it('names the same --request-id when a spawn response is lost, and the retry returns the existing worker', async () => {
    const requestId = randomUUID(); const workerId = randomUUID();
    const args = ['spawn', '--baseline', 'HEAD', '--request-id', requestId, 'Review the parser'];
    const fetch = lostAfterEffect(makeRunRecord({ id: workerId, baseBranch: 'a'.repeat(40) }));
    expect(await runWorkerCommand(args, env)).toBe(1);
    expect(json()).toMatchObject({ code: 'unavailable_transport', effect: 'unknown', requestId });
    expect(json().instruction).toContain(`--request-id ${requestId}`);
    expect(json().instruction).toMatch(/may have been created/i);
    expect(json().instruction).toMatch(/unchanged/i);
    expect(await runWorkerCommand(args, env)).toBe(0);
    expect(json()).toMatchObject({ workerId, baselineSha: 'a'.repeat(40) });
    expect(fetch.mock.calls.map(call => JSON.parse(String(call[1]?.body)).clientRequestId)).toEqual([requestId, requestId]);
  });

  it.each([[[]], [['--discard-work']]])('tells the caller to repeat destroy %j when its response is lost, and the retry returns the cleanup state', async flags => {
    const workerId = randomUUID();
    const args = ['destroy', workerId, ...flags];
    const fetch = lostAfterEffect({ workerId, state: 'complete', remaining: [] });
    expect(await runWorkerCommand(args, env)).toBe(1);
    expect(json()).toMatchObject({ code: 'unavailable_transport', effect: 'unknown', workerId });
    expect(json().instruction).toMatch(/may still be running/i);
    expect(json().instruction).toContain(`worker destroy ${workerId}${flags.map(flag => ` ${flag}`).join('')}`);
    expect(await runWorkerCommand(args, env)).toBe(0);
    expect(json()).toEqual({ workerId, state: 'complete', remaining: [] });
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('does not claim an unknown effect when spawn fails before dispatch', async () => {
    const fetch = vi.spyOn(globalThis, 'fetch');
    expect(await runWorkerCommand(['spawn', '--baseline', 'HEAD', '--request-id', randomUUID(), 'task'], {})).toBe(1);
    expect(json()).toEqual({ code: 'unavailable_transport', error: 'Delegation session is unavailable' });
    expect(fetch).not.toHaveBeenCalled();
  });
});
