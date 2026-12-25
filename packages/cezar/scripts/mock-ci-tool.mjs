// Offline harness fixtures share the real bundled MCP protocol, never a fake receipt.
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { request } from 'node:http';
import { publishFile } from './mock-publish.mjs';
import { basename } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { productEnv } from './product-env.mjs';

export async function probeCiTool(backend, wire, pr = process.env.HSQ_MOCK_CI_PR) {
  if (!pr) return;
  return probeSquawkTool(backend, wire, 'squawk_wait', { kind: 'pr', pr });
}

// Calls one Squawk tool the way the real harness would: through the wired MCP server (or Pi/OMP extension),
// or directly over the private tool IPC socket for the test-only fixture runner.
export async function probeSquawkTool(backend, wire, name, args, record = true, caller = callerOf(backend, false)) {
  const result = backend === 'fixture'
    ? await probeFixtureSocketTool(name, args)
    : backend === 'pi' || backend === 'omp'
      ? await probeExtensionTool(backend, wire, name, args, caller)
      : await probeMcpTool(mcpServerOf(backend, wire), name, args, caller);
  if (record && process.env.HSQ_MOCK_CI_RESULT) publishFile(process.env.HSQ_MOCK_CI_RESULT, JSON.stringify(result));
  return result;
}

/** Direct Unix-socket IPC call for the test-only fixture runner: real tool controller, zero MCP spawn overhead. */
async function probeFixtureSocketTool(name, args) {
  const socketPath = productEnv('TOOL_SOCKET');
  const token = productEnv('TOOL_TOKEN');
  if (!socketPath || !token) throw new Error('CI server absent');
  const body = name === 'squawk_wait' && args && typeof args === 'object' && !Array.isArray(args) && !('operation_id' in args)
    ? { ...args, operation_id: randomUUID() }
    : args;
  const response = await new Promise((resolve, reject) => {
    const req = request({
      socketPath,
      agent: false,
      path: `/api/v1/tools/${encodeURIComponent(name)}`,
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
        accept: 'application/x-squawk-tool-result+json',
      },
    }, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('error', reject);
      res.on('end', () => {
        try {
          const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          if (res.statusCode !== 200 && !parsed?.content) {
            resolve({ isError: true, content: [{ type: 'text', text: JSON.stringify(parsed) }] });
          } else {
            resolve(parsed);
          }
        } catch (error) {
          reject(error);
        }
      });
    });
    req.on('error', reject);
    req.end(JSON.stringify(body ?? {}));
  });
  return { names: [], response };
}

/** Pi and OMP load the tools as an extension the mock imports and calls in process. */
async function probeExtensionTool(backend, wire, name, args, caller) {
  const extensions = wire.flatMap((arg, index) => arg === '--extension' ? [wire[index + 1]] : []);
  const path = extensions.find(path => basename(path) === `${backend}-ci-wait.mjs`);
  if (!path) throw new Error('CI extension absent');
  // The real Pi loader compiles TS when running from source; installed script uses JS.
  if (existsSync(new URL('../src/ci-wait/mcp.ts', import.meta.url))) { const { register } = await import('tsx/esm/api'); register(); }
  const { default: extension } = await import(pathToFileURL(path));
  const tools = [];
  await extension({ registerTool(tool) { tools.push(tool); } });
  const tool = tools.find(tool => tool.name === name);
  if (!tool) throw new Error(`${name} not registered`);
  // A registered tool pi's tool selection hides answers the model the way pi 1.0.4 does.
  const response = backend === 'pi' && !piAdmits(wire, name)
    ? { isError: true, content: [{ type: 'text', text: `Tool ${name} not found` }] }
    : await tool.execute('ci-1', args, undefined, undefined, caller);
  return { names: tools.map(tool => tool.name), response };
}

const PARENT = 'session-parent';
const CHILD = 'session-child';
/** How each CLI names the caller of a tool call to Squawk's adapter (hearsay-tools/squawk#5865), recorded
 *  from Codex 0.179.0, Claude 2.1.355, Antigravity CLI 1.6.1 and OMP 19.8.7. The other CLIs send nothing. */
const CALLERS = {
  codex: child => ({
    'x-codex-turn-metadata': child
      ? { session_id: PARENT, thread_id: CHILD, parent_thread_id: PARENT, thread_source: 'subagent', subagent_kind: 'thread_spawn' }
      : { session_id: PARENT, thread_id: PARENT },
    sessionId: PARENT, threadId: child ? CHILD : PARENT,
  }),
  acp: child => ({
    'antigravity.google/conversation_id': child ? CHILD : PARENT,
    'antigravity.google/root_conversation_id': PARENT,
    ...(child ? { 'antigravity.google/parent_conversation_id': PARENT } : {}),
  }),
  claude: () => ({ 'claudecode/toolUseId': `toolu_${randomUUID()}` }),
  omp: child => ({ agent: child ? { kind: 'sub', id: 'Child', name: 'task', depth: 1, parentId: 'Main' } : { kind: 'main', id: 'Main', name: 'main', depth: 0 } }),
};
const callerOf = (backend, child) => CALLERS[backend]?.(child);

/** One Squawk tool call from a native subagent, as the CLI makes it. */
async function probeSubagentTool(backend, wire, name, args, announce) {
  const caller = callerOf(backend, true);
  if (backend === 'opencode') {
    const refusal = await openCodePluginRefusal(wire, name);
    if (refusal) {
      const result = { names: [], response: { isError: true, content: [{ type: 'text', text: refusal }] } };
      if (process.env.HSQ_MOCK_CI_RESULT) publishFile(process.env.HSQ_MOCK_CI_RESULT, JSON.stringify(result));
      return result;
    }
  }
  // Claude's stream names the call and its parent before the request leaves.
  if (backend === 'claude') announce(caller['claudecode/toolUseId'], name, args);
  return probeSquawkTool(backend, wire, name, args, true, caller);
}

/** Runs the `tool.execute.before` hooks of the runtime config's plugins for a call from a child session. */
async function openCodePluginRefusal(config, name) {
  const [server] = Object.keys(config.mcp ?? {}).filter(key => /^squawk_[0-9a-f]{32}$/.test(key));
  const client = { session: { get: async ({ path: { id } }) => ({ data: { id, ...(id === CHILD ? { parentID: PARENT } : {}) } }) } };
  for (const url of config.plugin ?? []) {
    for (const plugin of Object.values(await import(url))) {
      const hooks = await plugin({ client });
      try { await hooks['tool.execute.before']?.({ tool: `${server}_${name}`, sessionID: CHILD, callID: 'call-child' }, { args: {} }); }
      catch (error) { return error.message; }
    }
  }
  return undefined;
}

/** `${NAME}` placeholders in a server's env resolve from this process, as the harness does. */
const expandEnv = (env) => Object.fromEntries(Object.entries(env ?? {}).map(([key, value]) =>
  [key, value.replace(/\$\{([^}]+)\}/g, (_, name) => process.env[name] ?? '')]));

/** The Squawk MCP server a runner's wire names, with the environment it starts under. */
function mcpServerOf(backend, wire) {
  const http = wire?.mcpServers?.find(server => server.type === 'http');
  if (http) return { server: http };
  if (backend === 'claude') {
    const server = Object.values(JSON.parse(wire[wire.indexOf('--mcp-config') + 1]).mcpServers)[0];
    return { server, env: expandEnv(server.env) };
  }
  if (backend === 'codex') {
    const server = Object.entries(wire.config ?? {}).find(([key]) => /^mcp_servers\.squawk_[0-9a-f]{32}$/.test(key))?.[1];
    return { server, env: Object.fromEntries((server?.env_vars ?? []).map(name => [name, process.env[name]])) };
  }
  const local = Object.entries(wire.mcp ?? {}).find(([key]) => /^squawk_[0-9a-f]{32}$/.test(key))?.[1];
  return { server: local && { command: local.command[0], args: local.command.slice(1) }, env: { ...process.env, ...local?.environment } };
}

async function probeMcpTool({ server, env }, name, args, caller) {
  if (!server) throw new Error('CI server absent');
  // Loaded on use: the fixture runner's socket calls need no MCP client (hearsay-tools/squawk#4430).
  const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
  const client = new Client({ name: 'offline-harness', version: '1' });
  try {
    await client.connect(server.type === 'http'
      ? new (await import('@modelcontextprotocol/sdk/client/streamableHttp.js')).StreamableHTTPClientTransport(new URL(server.url), { requestInit: { headers: Object.fromEntries(server.headers.map(header => [header.name, header.value])) } })
      : new (await import('@modelcontextprotocol/sdk/client/stdio.js')).StdioClientTransport({ command: server.command, args: server.args, env, stderr: 'pipe' }));
    const list = await client.listTools();
    return { names: list.tools.map(tool => tool.name), response: await client.callTool({ name, arguments: args, ...(caller ? { _meta: caller } : {}) }) };
  } finally { await client.close(); }
}

// hearsay-tools/cezarion#2397: a scripted reply that finishes, asks or waits calls the Squawk
// lifecycle tool over the session's own wire before its turn ends, as an agent does. It
// returns '' (a refusal is the tool's answer, not the mock's failure), or a note for the turn
// text when the tool could not be reached, so the transcript says why the turn did not settle.
export async function lifecycleCall(backend, wire, name, args) {
  try { await probeSquawkTool(backend, wire, name, args, false); return ''; }
  catch (error) { return `\n\n(mock: ${name} failed: ${error?.message ?? error})`; }
}
/** The one-question card the portable ask scenarios send. */
export const LIBRARY_QUESTIONS = [{ header: 'Library', question: 'Which test library?', options: [{ label: 'Vitest' }, { label: 'Node test' }] }];
export const ASK_CONTEXT = 'A choice is needed before I continue.';
export const DONE = ['squawk_done', {}];
export const ask = (questions = LIBRARY_QUESTIONS, context = ASK_CONTEXT) => ['squawk_ask', { context, questions }];
export const wait = (note = 'Re-check the downstream work.') => ['squawk_wait', { kind: 'timer', seconds: 60, note }];

// pi reads --tools as an allowlist and --no-tools as an empty one; with neither (Squawk's default
// list sends --no-builtin-tools), an extension's tools are active once registered
// (hearsay-tools/cezarion#1305).
function piAdmits(wire, name) {
  const index = wire.lastIndexOf('--tools');
  if (index !== -1) return wire[index + 1].split(',').includes(name);
  return !wire.includes('--no-tools');
}

export async function ciPrompt(backend, wire, text) {
  const pr = /mock:ci-wait(?:\s+(https:\/\/[^\s"\\]+))?/.exec(text)?.[1] ?? 'https://github.com/owner/repo/pull/1';
  const result = await probeCiTool(backend, wire, pr);
  return JSON.stringify(result.response);
}

const SQUAWK_TOOL_NAME = /cezar-tool\s+([a-z_]+)/;

/** The native approval gate needs the first tool's name before executing the prompt. */
export function squawkToolName(text) {
  return new RegExp(`mock:${SQUAWK_TOOL_NAME.source}`).exec(text)?.[1];
}

// `mock:cezar-tool <name> <base64-json-args>` calls any Squawk tool with those arguments
// (hearsay-tools/cezarion#1233). Base64, standard or URL-safe, survives every wire's escaping.
// Several calls run in order within one turn; `"wait_id": "last"` names the wait the previous
// answer registered, so a turn can open a wait and cancel it. `mock:gate <base64 path>` between
// them holds the turn there until that file exists, so a test can act between two calls, or
// between the last call and the turn end (hearsay-tools/cezarion#2397). `mock:cezar-tool-nested <name>
// <base64-json-args>` makes that call from a native subagent (hearsay-tools/squawk#5865).
export async function toolPrompt(backend, wire, text, announce) {
  const steps = [...text.matchAll(new RegExp(`mock:(?:cezar-tool(-nested)?\\s+([a-z_]+)\\s+([A-Za-z0-9+/=_-]+)|gate\\s+([A-Za-z0-9+/=_-]+))`, 'g'))];
  if (!steps.some(step => step[2])) throw new Error('mock:cezar-tool needs a tool name and base64 JSON arguments');
  const responses = [];
  let last;
  let lastAutomation;
  for (const [, child, name, encoded, gate] of steps) {
    if (gate) { await gateOpen(Buffer.from(gate, 'base64').toString('utf8')); continue; }
    const args = JSON.parse(Buffer.from(encoded, 'base64').toString('utf8'));
    if (args.wait_id === 'last') args.wait_id = last;
    if (name === 'squawk_automation' && args.id === 'last') args.id = lastAutomation;
    const result = await (child ? probeSubagentTool(backend, wire, name, args, announce) : probeSquawkTool(backend, wire, name, args));
    try {
      const parsed = JSON.parse(result.response.content[0].text.split('\n')[0]);
      last = parsed.wait_id ?? parsed.waitId ?? last;
    } catch { /* a refusal names no wait */ }
    if (name === 'squawk_automation') {
      try { lastAutomation = JSON.parse(result.response.content[0].text.split('\n')[0]).automation?.id ?? lastAutomation; } catch { /* a refusal names no automation */ }
    }
    responses.push(JSON.stringify(result.response));
  }
  // `mock:then <base64 text>` ends the turn with that text after the calls (an ask line, say).
  const then = /mock:then\s+([A-Za-z0-9+/=_-]+)/.exec(text);
  if (then) responses.push(Buffer.from(then[1], 'base64').toString('utf8'));
  return responses.join('\n');
}

async function gateOpen(path) {
  const deadline = Date.now() + 15_000;
  while (!existsSync(path)) {
    if (Date.now() > deadline) throw new Error(`mock:gate ${path} was not opened`);
    await new Promise(resolve => setTimeout(resolve, 10));
  }
}

// `mock:preview-serve <port>` registers the e2e fixture app (`node preview-app.mjs <port>`) as a live preview.
export async function previewPrompt(backend, wire, text) {
  const port = Number(/mock:preview-serve\s+(\d+)/.exec(text)?.[1]);
  const fixture = fileURLToPath(new URL('../../web/e2e/fixtures/preview-app.mjs', import.meta.url));
  const result = await probeSquawkTool(backend, wire, 'squawk_preview_serve', { command: `node "${fixture}" ${port}`, port, label: 'web' });
  return JSON.stringify(result.response);
}
