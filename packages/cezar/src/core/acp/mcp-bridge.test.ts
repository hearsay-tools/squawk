import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { request, type IncomingMessage } from 'node:http';
import { Server } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { pidExists } from '../process-stat.ts';
import { acpMcpBridge } from './mcp-bridge.ts';

/** An MCP command that writes its PID, then answers each request with the request's own params. */
const ECHO = `
require('node:fs').writeFileSync(process.env.PID_FILE, String(process.pid));
setInterval(() => {}, 1000);
require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
  const { id, params } = JSON.parse(line);
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result: params }) + '\\n');
});`;

let dir: string;
let pidFile: string;
const childPid = async () => Number(await readFile(pidFile, 'utf8'));
beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), 'acp-bridge-')); pidFile = join(dir, 'pid'); });
afterEach(async () => {
  vi.restoreAllMocks();
  const pid = await childPid();
  if (pidExists(pid)) process.kill(pid, 'SIGKILL');
  await rm(dir, { recursive: true, force: true });
});

const start = () => acpMcpBridge({ cwd: dir, userPrompt: '', toolGrant: { kind: 'unset' }, squawkTools: { name: 'squawk', command: process.execPath, args: ['-e', ECHO] } },
  { ...process.env, PID_FILE: pidFile }, 'squawk');

/** Send `parts` as separate HTTP chunks. Status 0: the bridge closed the connection before the client read its answer. */
async function post(descriptor: Record<string, unknown>, parts: readonly Buffer[]): Promise<{ status: number; body: string }> {
  const [authorization] = descriptor.headers as Array<{ name: string; value: string }>;
  const call = request(String(descriptor.url), { method: 'POST', headers: { [authorization!.name]: authorization!.value } });
  const answered = once(call, 'response') as Promise<[IncomingMessage]>;
  for (const part of parts) call.write(part);
  call.end();
  const response = await answered.then(([message]) => message, () => undefined);
  if (!response) return { status: 0, body: '' };
  let body = '';
  for await (const chunk of response.setEncoding('utf8')) body += chunk;
  return { status: response.statusCode!, body };
}
const frame = (text: string) => Buffer.from(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'echo', params: { text } }));

it('keeps a character that two HTTP chunks split', async () => {
  const bridge = (await start())!;
  const bytes = frame('zażółć');
  const split = bytes.indexOf(Buffer.from('ż')) + 1;
  const { status, body } = await post(bridge.descriptor, [bytes.subarray(0, split), bytes.subarray(split)]);
  expect({ status, result: JSON.parse(body).result }).toEqual({ status: 200, result: { text: 'zażółć' } });
  await bridge.close();
});

it('limits a request by its size in bytes', async () => {
  const bridge = (await start())!;
  // 600,000 characters, 1.2 MB.
  expect((await post(bridge.descriptor, [frame('ą'.repeat(600_000))])).status).not.toBe(200);
  expect((await post(bridge.descriptor, [frame('a'.repeat(600_000))])).status).toBe(200);
  await bridge.close();
});

it('stops the MCP command when the HTTP server cannot listen', async () => {
  vi.spyOn(Server.prototype, 'listen').mockImplementation(function (this: Server) {
    // bound: the command writes its PID as its first act, and the test needs a running command.
    void vi.waitFor(childPid, { timeout: 15_000 }).then(() => this.emit('error', new Error('no port')));
    return this;
  });
  await expect(start()).rejects.toThrow('no port');
  expect(pidExists(await childPid())).toBe(false);
});
