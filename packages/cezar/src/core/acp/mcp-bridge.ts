import { randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage } from 'node:http';
import { z } from 'zod';
import type { AgentRunSpec } from '../agent-runner.ts';
import { boundOutputDrainAfterExit } from '../runner-runtime.ts';
import { signalSession, spawnSessionLeader } from '../session-process.ts';
import { AcpRpcError, AcpTransport } from './transport.ts';

const MAX_REQUEST_BYTES = 1_048_576;
const mcpFrameSchema = z.object({ jsonrpc: z.literal('2.0'), id: z.union([z.number(), z.string()]).optional(), method: z.string(), params: z.unknown().optional() });

export interface AcpMcpBridge {
  /** The `mcpServers` entry for `AcpSession.open`. */
  readonly descriptor: Record<string, unknown>;
  close(): Promise<void>;
}

/** Decodes after the last chunk: a chunk can end inside a character. */
async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of req as AsyncIterable<Buffer>) {
    bytes += chunk.length;
    if (bytes > MAX_REQUEST_BYTES) throw new Error('MCP request too large');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

/** Offers the stdio command of `spec.squawkTools` as an HTTP MCP server on loopback, behind a token
 *  of this session, for an agent that takes HTTP servers only. The command stays Squawk's own child. */
export async function acpMcpBridge(spec: AgentRunSpec, env: NodeJS.ProcessEnv, name: string): Promise<AcpMcpBridge | undefined> {
  if (!spec.squawkTools) return undefined;
  const command = spec.squawkTools;
  const child = spawnSessionLeader(command.command, command.args, { cwd: spec.cwd, env, scope: spec.scope, purpose: 'agent-mcp', timings: spec.timings });
  boundOutputDrainAfterExit(child);
  const exited = new Promise<void>(resolve => child.once('close', () => resolve()));
  child.stderr.resume();
  const rpc = new AcpTransport({ input: child.stdin, output: child.stdout }, {
    notification: () => {}, request: () => { throw new AcpRpcError(-32601, 'Unsupported client request'); },
  });
  child.on('error', error => rpc.close(error));
  const token = randomUUID();
  const server = createServer((req, res) => {
    if (req.headers.authorization !== `Bearer ${token}`) { res.writeHead(403).end(); return; }
    if (req.method !== 'POST') { res.writeHead(405).end(); return; }
    void (async () => {
      const frame = mcpFrameSchema.parse(JSON.parse(await readBody(req)));
      if (frame.id === undefined) { rpc.notify(frame.method, frame.params); res.writeHead(202).end(); return; }
      let response: unknown;
      try { response = { jsonrpc: '2.0', id: frame.id, result: await rpc.request(frame.method, frame.params) }; }
      catch (error) { const failure = error instanceof AcpRpcError ? error : new AcpRpcError(-32603, 'MCP command unavailable'); response = { jsonrpc: '2.0', id: frame.id, error: { code: failure.code, message: failure.message } }; }
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(response));
    })().catch(() => {
      // The rest of a refused body is not read, so this connection cannot carry another request.
      if (!res.headersSent) res.writeHead(400, { connection: 'close' });
      res.end();
    });
  });
  let closing: Promise<void> | undefined;
  const close = () => closing ??= (async () => {
    rpc.close(); server.closeAllConnections(); server.close(); child.stdin.end();
    if (child.exitCode !== null || child.signalCode !== null) return;
    signalSession(child, 'SIGTERM');
    const timer = setTimeout(() => signalSession(child, 'SIGKILL'), spec.timings?.killGraceMs ?? 10_000);
    try { await exited; } finally { clearTimeout(timer); }
  })();
  try {
    await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('MCP bridge has no address');
    return { close, descriptor: { type: 'http', name, url: `http://127.0.0.1:${address.port}/mcp`, headers: [{ name: 'Authorization', value: `Bearer ${token}` }] } };
  } catch (error) {
    await close();
    throw error;
  }
}
