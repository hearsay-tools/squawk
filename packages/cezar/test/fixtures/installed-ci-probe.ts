import assert from 'node:assert/strict';
import type { Client as McpClient } from '@modelcontextprotocol/sdk/client/index.js';
import type { StdioClientTransport as McpTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import type { CiToolController as Controller } from '../../src/ci-wait/controller.ts';
import type { createRunner as RunnerFactory } from '../../src/core/runner-registry.ts';
import type { AgentEvent } from '../../src/core/agent-runner.ts';
import type { SquawkTool } from '../../src/ci-wait/tools.ts';
import type { WAIT_KIND, WAIT_PHASE, WAIT_SOURCE, WAIT_VIA } from '@open-mercato/cezar-contract/wait-factories.testkit';

export type CiProbeScenario = {
  kind: typeof WAIT_KIND.pr;
  phase: typeof WAIT_PHASE.open;
  source: typeof WAIT_SOURCE.agent;
  via: typeof WAIT_VIA.squawk_wait;
};

// The extension scripts are plain JS. Model the registration surface they expose,
// deriving invocation and result types from the shared tool contract.
type RegisteredTool = {
  name: string;
  execute(callId: string, params: Parameters<SquawkTool['invoke']>[0]): ReturnType<SquawkTool['invoke']>;
};
type Extension = (api: { registerTool(tool: RegisteredTool): void }) => Promise<void>;

// Application types resolve from src at compile time. The bootstrap supplies only
// installed runtime modules; this probe has no application value imports.
export async function probe({ Client, StdioClientTransport, CiToolController, createRunner, piExtensionUrl, ompExtensionUrl }: {
  Client: typeof McpClient;
  StdioClientTransport: typeof McpTransport;
  CiToolController: typeof Controller;
  createRunner: typeof RunnerFactory;
  piExtensionUrl: string;
  ompExtensionUrl: string;
}, scenario: CiProbeScenario): Promise<void> {
  assert.deepEqual(process.execArgv, []);
  assert.equal(process.env.NODE_OPTIONS, '');
  // Live preview is on by default: the default and opt-out assertions below must not depend on the caller's environment.
  delete process.env.CEZ_PREVIEW;
  delete process.env.HSQ_PREVIEW;
  delete process.env.CEZ_AUTOMATIONS;
  delete process.env.HSQ_AUTOMATIONS;
  const controller = await CiToolController.start();
  let count = 0;
  const wait = { id:'11111111-1111-4111-8111-111111111111', generation:'generation', turnId:'turn', timeoutSeconds:1800, prUrl:'https://github.com/owner/repo/pull/1', repository:'owner/repo', prNumber:1, headSha:'a'.repeat(40), registeredAt:'2026-09-22T00:00:00.000Z', deadline:'2026-09-22T00:30:00.000Z', until:'checks' as const, wakeOnConflict:true, phase:'registered' as const };
  const handlers: Parameters<Controller['provision']>[0] = {
    registerWait: async () => { count++; return { answer: { ok:true, wait_id:wait.id, kind:scenario.kind, deadline:wait.deadline, open_waits:[] }, wait: { ...wait, ...scenario } }; },
    cancelWait: async () => ({ cancelled:true, wait_id:wait.id, open_waits:[] }),
    ask: async () => { throw new Error('Unexpected ask in installed CI smoke'); },
    finishTurn: async () => { throw new Error('Unexpected finish in installed CI smoke'); },
  };
  const session = controller.provision(handlers);
  assert.equal(session.descriptor.args.length, 1);
  assert.match(session.descriptor.args[0]!, /mcp\.js$/);
  const client = new Client({ name:'installed-ci-smoke', version:'1' });
  try {
   await client.connect(new StdioClientTransport({ ...session.descriptor, env:session.env, stderr:'pipe' }));
   assert.match(client.getInstructions() ?? '', /^The interface to (Cezarion|Squawk)[^\n]*\n- squawk_wait: /);
   // hearsay-tools/cezarion#1236: the deprecated CI alias is gone.
   assert.ok(!(client.getInstructions() ?? '').includes('cezar_wait_for_ci'));
   const tools = await client.listTools();
   const coreTools = ['squawk_wait', 'squawk_ask', 'squawk_cancel_wait', 'squawk_done', 'squawk_action'];
   const previewTools = ['squawk_preview_serve', 'squawk_preview_stop'];
   const automationTools = ['squawk_schedule_task', 'squawk_automation', 'squawk_scheduled_tasks'];
   // The bundled Preview feature lists after the core tools and before the automations tools.
   const defaultTools = [...coreTools, ...previewTools, ...automationTools];
   assert.deepEqual(tools.tools.map(tool => tool.name), defaultTools);
   assert.match(client.getInstructions() ?? '', /^- squawk_preview_serve: load when you have started, or are about to start, a web server the user should click through\.$/m);
   assert.match(client.getInstructions() ?? '', /^- squawk_preview_stop: load when your (Cezar|Squawk)-started preview server needs stopping or restarting\.$/m);
   const optedOutClient = new Client({ name:'installed-opt-out-smoke', version:'1' });
   try {
     process.env.HSQ_AUTOMATIONS = '0';
     const optedOut = controller.provision(handlers);
     delete process.env.HSQ_AUTOMATIONS;
     await optedOutClient.connect(new StdioClientTransport({ ...optedOut.descriptor, env:optedOut.env, stderr:'pipe' }));
     assert.deepEqual((await optedOutClient.listTools()).tools.map(tool => tool.name), [...coreTools, ...previewTools]);
   } finally { await optedOutClient.close(); }
   assert.equal(count, 0);
   // Preview off: neither preview tool appears in the listing or in the instructions. An explicit
   // empty HSQ_PREVIEW wins over a legacy CEZ_PREVIEW=1.
   for (const off of [{ HSQ_PREVIEW: '0' }, { HSQ_PREVIEW: '', CEZ_PREVIEW: '1' }]) {
     const previewOffClient = new Client({ name:'installed-preview-off-smoke', version:'1' });
     try {
       Object.assign(process.env, off);
       const previewOff = controller.provision(handlers);
       for (const key of Object.keys(off)) delete process.env[key];
       await previewOffClient.connect(new StdioClientTransport({ ...previewOff.descriptor, env:previewOff.env, stderr:'pipe' }));
       const names = (await previewOffClient.listTools()).tools.map(tool => tool.name);
       assert.deepEqual(names, [...coreTools, ...automationTools]);
       assert.ok(!(previewOffClient.getInstructions() ?? '').includes('squawk_preview_'));
       assert.equal(previewOff.env.HSQ_PREVIEW, '0');
       assert.equal(previewOff.env.CEZ_PREVIEW, '0');
     } finally { await previewOffClient.close(); }
   }
   const opened = await client.callTool({ name:'squawk_wait', arguments:{ kind:scenario.kind, pr:wait.prUrl } });
   assert.notEqual(opened.isError, true);
   assert.match(JSON.stringify(opened), new RegExp(wait.id));
   assert.match(JSON.stringify(opened), /End your turn to wait/);
   const closed = await client.callTool({ name:'squawk_cancel_wait', arguments:{ wait_id:wait.id } });
   assert.notEqual(closed.isError, true);
   assert.equal(count, 1);
   Object.assign(process.env, session.env);
   assert.match(session.env.HSQ_TOOL_CLIENT ?? '', /\/dist\/ci-wait\/client\.js$/);
   const { default: piExtension } = await import(piExtensionUrl) as { default: Extension };
   const registered: RegisteredTool[] = [];
   await piExtension({ registerTool(tool) { registered.push(tool); } });
   assert.deepEqual(registered.map(tool => tool.name), defaultTools);
   const piResult = await registered[0]!.execute('pi-call', {kind:scenario.kind, pr:wait.prUrl});
   assert.notEqual(piResult.isError, true);
   assert.equal(count, 2);
   const { default: ompExtension } = await import(ompExtensionUrl) as { default: Extension };
   const ompRegistered: RegisteredTool[] = [];
   await ompExtension({ registerTool(tool) { ompRegistered.push(tool); } });
   assert.deepEqual(ompRegistered.map(tool => tool.name), defaultTools);
   const ompResult = await ompRegistered[0]!.execute('omp-call', {kind:scenario.kind, pr:wait.prUrl});
   assert.notEqual(ompResult.isError, true);
   assert.equal(count, 3);
   process.env.CEZ_DRY_RUN = '1';
   delete process.env.CEZ_CODEX_BIN;
   delete process.env.CEZ_OPENCODE_BIN;
   delete process.env.CEZ_OMP_BIN;
   for (const backend of ['codex', 'opencode', 'omp'] as const) {
     const events: AgentEvent[] = [];
     await (await createRunner(backend)).run({ cwd:process.cwd(), userPrompt:'mock:ci-wait ' + wait.prUrl, toolGrant:{kind:'unset'}, squawkTools:session.descriptor, env:session.env, timeoutMs:10_000 }, event => events.push(event));
     assert.ok(!events.some(event => event.type === 'error'), JSON.stringify(events));
   }
   assert.equal(count, 6);
   console.log('installed CI adapters passed');
  } finally { await client.close(); await controller.close(); }
}
