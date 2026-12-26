// A stdio MCP server with one tool, `probe_ping`. It stands in for Squawk's own tools in a recording.
import { createInterface } from 'node:readline';

const TOOL = {
  name: 'probe_ping', description: 'Returns a pong with the given word.',
  inputSchema: { type: 'object', properties: { word: { type: 'string' } }, required: ['word'] },
};
const replies = {
  initialize: params => ({ protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'squawk-probe', version: '1' } }),
  'tools/list': () => ({ tools: [TOOL] }),
  'tools/call': params => ({ content: [{ type: 'text', text: `pong ${params.arguments?.word}` }] }),
  ping: () => ({}),
};

createInterface({ input: process.stdin }).on('line', line => {
  const { id, method, params } = JSON.parse(line);
  if (id === undefined) return;
  const reply = replies[method];
  const body = reply ? { result: reply(params ?? {}) } : { error: { code: -32601, message: 'Method not found' } };
  process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id, ...body })}\n`);
});
