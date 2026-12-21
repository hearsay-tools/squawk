import { sealTestRunners } from '../../core/runner-registry.testkit.ts';
import { agentEventLog } from '../../core/agent-event-log.testkit.ts';
import { processExit } from '../../process-exit.testkit.ts';
import { withRejectedInput } from '../../core/owned-input-delivery.testkit.ts';
import { mkdtemp, rm, readFile, writeFile, access } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import type { AgentEvent } from '../../core/agent-runner.ts';
import type { UiEvent } from '../../core/ui-events.ts';
import { AntigravityRunner } from './antigravity-runner.ts';
import { antigravityRunner } from './definition.ts';
import { pidExists } from '../../core/process-stat.ts';
import { permissionPolicy } from './permissions.ts';
import { antigravityTool } from './tool-normalization.ts';
import type { AcpPermissionRequest } from '@hearsay-tools/squawk/plugin/acp';
import { parseUsageLimit } from '../../core/usage-limit.ts';

sealTestRunners(antigravityRunner);
const dirs: string[] = [];
afterEach(async () => { await Promise.all(dirs.splice(0).map(dir => rm(dir, { recursive: true, force: true }))); });
const bin = join(import.meta.dirname, '../../../scripts/mock-acp.mjs');
async function workspace() { const dir = await mkdtemp(join(tmpdir(), 'antigravity-')); dirs.push(dir); return dir; }

it('saves system instructions on session/new, prepends them to a resumed opening turn and sets native options first', async () => {
  const cwd = await workspace(); const wire = join(cwd, 'wire');
  const result = await new AntigravityRunner({ bin }).run({ cwd, toolGrant: { kind: 'unset' }, userPrompt: 'inspect the working tree',
    resume: true, sessionId: 'saved-session', systemPrompt: 'Follow these instructions', model: 'custom-model', effort: 'high',
    additionalDirectories: ['/extra'], env: { HSQ_MOCK_STDIN_FILE: wire } });
  expect(result).toMatchObject({ sessionId: 'saved-session', tokensUsed: 7 });
  const frames = (await readFile(wire, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
  const opening = frames.find(frame => frame.method === 'session/resume').params;
  // The CLI saved the session/new prompt with the session; a resent _meta one would be appended twice.
  expect(opening).toEqual({ sessionId: 'saved-session', cwd, mcpServers: [] });
  // In the thread instead: prepended to the resumed opening turn, as Codex and OpenCode do.
  expect(frames.find(frame => frame.method === 'session/prompt').params.prompt).toEqual([{ type: 'text', text: 'Follow these instructions\n\n---\n\ninspect the working tree' }]);
  expect(frames.filter(frame => frame.method === 'session/set_config_option').map(frame => frame.params)).toEqual([
    { sessionId: 'saved-session', configId: 'mode', value: 'default' },
    { sessionId: 'saved-session', configId: 'model', value: 'custom-model' },
    { sessionId: 'saved-session', configId: 'thought_level', value: 'high' },
  ]);
  const fresh = join(cwd, 'fresh');
  await new AntigravityRunner({ bin }).run({ cwd, toolGrant: { kind: 'unset' }, userPrompt: 'inspect', systemPrompt: 'Follow these instructions', env: { HSQ_MOCK_STDIN_FILE: fresh } });
  const created = (await readFile(fresh, 'utf8')).trim().split('\n').map(line => JSON.parse(line)).find(frame => frame.method === 'session/new').params;
  expect(created._meta).toEqual({ antigravity: { systemPrompt: { append: 'Follow these instructions' } } });
});

it('continues a session the CLI cannot resume in a fresh session with the full system prompt, fallback context prefix, and skill', async () => {
  const cwd = await workspace(); const wire = join(cwd, 'wire'); const events: AgentEvent[] = [];
  const contextPrefix = '<cezar-context id="handoff">\n# Handoff\n</cezar-context>\n\n<cezar-context id="vision">\nVISION-FALLBACK\n</cezar-context>\n\n---\n\n';
  const result = await new AntigravityRunner({ bin }).run({ cwd, toolGrant: { kind: 'unset' }, userPrompt: 'continue the work',
    resume: true, sessionId: 'registry-session', systemPrompt: 'Shared tail', resumeFallbackSystemPrompt: 'Skill text\n\nShared tail',
    resumeFallbackContextPrefix: contextPrefix,
    resumeFallbackSkill: { id: 'probe-alpha', args: '' }, env: { HSQ_MOCK_STDIN_FILE: wire } }, event => events.push(event));
  expect(result.sessionId).not.toBe('registry-session');
  const frames = (await readFile(wire, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
  expect(frames.find(frame => frame.method === 'session/new').params._meta).toEqual({ antigravity: { systemPrompt: { append: 'Skill text\n\nShared tail' } } });
  expect(frames.find(frame => frame.method === 'session/prompt').params.prompt).toEqual([{ type: 'text', text: `/probe-alpha ${contextPrefix}continue the work` }]);
  expect(events).toContainEqual(expect.objectContaining({ type: 'note', message: expect.stringContaining('could not resume session registry-session') }));
});

it('omits resumeFallbackContextPrefix on a successful session/resume and injects it on a plain lost-session fallback', async () => {
  const cwd = await workspace();
  const contextPrefix = '<cezar-context id="handoff">\n# Handoff\n</cezar-context>\n\n<cezar-context id="vision">\nVISION-FALLBACK\n</cezar-context>\n\n---\n\n';
  const resumedWire = join(cwd, 'resumed-wire');
  await new AntigravityRunner({ bin }).run({
    cwd, toolGrant: { kind: 'unset' }, userPrompt: 'keep going',
    resume: true, sessionId: 'saved-session', systemPrompt: 'Follow these instructions',
    resumeFallbackContextPrefix: contextPrefix, env: { HSQ_MOCK_STDIN_FILE: resumedWire },
  });
  const resumedFrames = (await readFile(resumedWire, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
  expect(resumedFrames.find(frame => frame.method === 'session/prompt').params.prompt).toEqual([
    { type: 'text', text: 'Follow these instructions\n\n---\n\nkeep going' },
  ]);

  const fallbackWire = join(cwd, 'fallback-wire');
  await new AntigravityRunner({ bin }).run({
    cwd, toolGrant: { kind: 'unset' }, userPrompt: 'keep going',
    resume: true, sessionId: 'registry-session', systemPrompt: 'Follow these instructions',
    resumeFallbackContextPrefix: contextPrefix, env: { HSQ_MOCK_STDIN_FILE: fallbackWire },
  });
  const fallbackFrames = (await readFile(fallbackWire, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
  expect(fallbackFrames.find(frame => frame.method === 'session/prompt').params.prompt).toEqual([
    { type: 'text', text: `${contextPrefix}keep going` },
  ]);
});

it('fails the session result when a turn the agent started on its own fails', async () => {
  const cwd = await workspace(); const events: AgentEvent[] = [];
  await expect(new AntigravityRunner({ bin }).run({ cwd, toolGrant: { kind: 'unset' }, userPrompt: 'mock:late-error' }, event => events.push(event)))
    .rejects.toThrow('agent executor error');
  expect(events.filter(event => event.type === 'done')).toEqual([]);
});

it('fails on the CLI quota text with an error the usage-limit resume reads', async () => {
  const cwd = await workspace(); const before = Date.now();
  const failure = await new AntigravityRunner({ bin }).run({ cwd, toolGrant: { kind: 'unset' }, userPrompt: 'mock:quota' }).then(() => undefined, (error: unknown) => error);
  expect(failure).toBeInstanceOf(Error);
  const message = (failure as Error).message;
  expect(message).toContain('⚠ Individual quota reached.');
  const hit = parseUsageLimit(message);
  const wait = (3 * 3600 + 54 * 60 + 9) * 1000;
  expect(hit?.evidence).toBe('delay');
  expect(hit!.resetAt.getTime()).toBeGreaterThanOrEqual(before + wait);
  expect(hit!.resetAt.getTime()).toBeLessThanOrEqual(Date.now() + wait);
});

it('says when a grant without Read cannot stop native file reads', async () => {
  const cwd = await workspace(); const events: AgentEvent[] = [];
  await new AntigravityRunner({ bin }).run({ cwd, toolGrant: { kind: 'explicit', tools: ['Bash'] }, userPrompt: 'inspect' }, event => events.push(event));
  expect(events).toContainEqual(expect.objectContaining({ type: 'note', message: expect.stringContaining('cannot stop native file reads') }));
  const granted: AgentEvent[] = [];
  await new AntigravityRunner({ bin }).run({ cwd, toolGrant: { kind: 'explicit', tools: ['Read', 'Bash'] }, userPrompt: 'inspect' }, event => granted.push(event));
  expect(granted.filter(event => event.type === 'note' && event.message.includes('native file reads'))).toEqual([]);
});

it('launches the CLI ACP server on the account folder with per-account file token storage and no subagent denial guard', async () => {
  const cwd = await workspace(); const account = join(cwd, 'account');
  const result = await new AntigravityRunner({ bin }).run({ cwd, toolGrant: { kind: 'unset' }, userPrompt: 'mock:account-homes', env: { GEMINI_HOME: account } });
  const launched = JSON.parse(result.text);
  expect(launched).toMatchObject({ gemini: account, appData: 'antigravity-cli', ssh: '127.0.0.1 0 127.0.0.1 0' });
  expect(launched).not.toHaveProperty('geminiHome');
  expect(launched.addDir).toBeUndefined();
});

it('runs native subagents with forwarded permissions and nests ACP and transcript child items under the Task call', async () => {
  const cwd = await workspace(); const ui: UiEvent[] = [];
  const result = await new AntigravityRunner({ bin }).run(
    { cwd, toolGrant: { kind: 'explicit', tools: ['Read', 'Bash'] }, userPrompt: 'mock:subagent-nested', env: { GEMINI_HOME: join(cwd, 'account') } },
    undefined,
  );
  expect(result.text).toBe('Subagent reported: sub-ok');

  const session = new AntigravityRunner({ bin }).startSession(
    { cwd, toolGrant: { kind: 'explicit', tools: ['Read', 'Bash'] }, userPrompt: 'mock:subagent-nested', env: { GEMINI_HOME: join(cwd, 'account') } },
    undefined,
    { autoEndAfterFirstTurn: true, onUiEvent: event => { ui.push(event); } },
  );
  await session.result;

  const startedTask = ui.find(event => event.type === 'item.started' && event.item.kind === 'tool' && event.item.id === 'call_sub_spawn');
  const completedTask = ui.find(event => event.type === 'item.completed' && event.item.kind === 'tool' && event.item.id === 'call_sub_spawn');
  // oxlint-disable-next-line cez/test-enum-literal -- UI tool status is independent of run status.
  expect(startedTask).toMatchObject({ item: { name: 'Task', toolKind: 'task', title: 'Task: Shell Runner', status: 'running', input: expect.objectContaining({ subagent_type: 'self' }) } });
  expect(completedTask).toMatchObject({ item: { name: 'Task', toolKind: 'task', title: 'Task: Shell Runner', status: 'completed' } });

  const childItems = ui.flatMap(event => event.type === 'item.completed' && event.item.parentItemId === 'call_sub_spawn' ? [event.item] : []);
  // ACP-forwarded run_command appears once (deduplicated against the child transcript) and nests under call_sub_spawn.
  const childBash = childItems.filter(item => item.kind === 'tool' && item.name === 'Bash');
  expect(childBash).toEqual([expect.objectContaining({ id: '7bb3c467-2cb1-4fdc-a962-db063faac0e6:call_child_cmd', status: 'completed', output: 'sub-ok\n', exitCode: 0 })]);
  // Non-prompting child steps from transcript_full.jsonl also nest under call_sub_spawn.
  expect(childItems).toContainEqual(expect.objectContaining({ kind: 'reasoning', text: 'Checking sample.txt and running echo.' }));
  expect(childItems).toContainEqual(expect.objectContaining({ kind: 'tool', name: 'Read', output: '1: hello from sample file' }));
  expect(childItems).toContainEqual(expect.objectContaining({ kind: 'message', text: 'Reported results to the parent agent.' }));
  // Identical forwarded child and parent MCP calls recover outputs from their own transcripts without colliding.
  expect(ui).toContainEqual({ type: 'item.updated', late: true, item: expect.objectContaining({ id: '7bb3c467-2cb1-4fdc-a962-db063faac0e6:call_child_mcp', parentItemId: 'call_sub_spawn', output: 'child-mcp-result' }) });
  expect(ui).toContainEqual({ type: 'item.updated', late: true, item: expect.objectContaining({ id: 'call_parent_mcp', output: 'parent-mcp-result' }) });
  expect(ui.find((event): event is Extract<UiEvent, { type: 'item.updated' }> => event.type === 'item.updated' && event.item.id === 'call_parent_mcp')?.item.parentItemId).toBeUndefined();
});

it('enforces the step tool grant on forwarded subagent permission requests', async () => {
  const cwd = await workspace(); const ui: UiEvent[] = [];
  const session = new AntigravityRunner({ bin }).startSession(
    { cwd, toolGrant: { kind: 'explicit', tools: ['Read'] }, userPrompt: 'mock:subagent-nested', env: { GEMINI_HOME: join(cwd, 'account') } },
    undefined,
    { autoEndAfterFirstTurn: true, onUiEvent: event => { ui.push(event); } },
  );
  const result = await session.result;
  expect(result.text).toBe('Subagent command denied');
  expect(ui).toContainEqual(expect.objectContaining({
    type: 'item.completed',
    // oxlint-disable-next-line cez/test-enum-literal -- UI tool status is independent of run status.
    item: expect.objectContaining({ id: '7bb3c467-2cb1-4fdc-a962-db063faac0e6:call_child_cmd', parentItemId: 'call_sub_spawn', status: 'failed' }),
  }));
});

it('fills a read card from the CLI transcript row written after the wire completed the call', async () => {
  const cwd = await workspace(); const ui: UiEvent[] = [];
  let resolveAmended!: (item: UiEvent) => void;
  const amended = new Promise<UiEvent>(resolve => { resolveAmended = resolve; });
  const session = new AntigravityRunner({ bin }).startSession({ cwd, toolGrant: { kind: 'unset' }, userPrompt: 'mock:transcript-read', env: { GEMINI_HOME: join(cwd, 'account') } }, undefined, {
    onUiEvent: event => { ui.push(event); if (event.type === 'item.updated' && event.item.kind === 'tool' && event.item.output) resolveAmended(event); },
  });
  expect(await amended).toMatchObject({ type: 'item.updated', late: true, item: { id: 'call_transcript', name: 'Read', status: 'completed', output: '1: mock transcript line' } });
  expect(ui.find(event => event.type === 'item.completed' && event.item.kind === 'tool')).toMatchObject({ item: { id: 'call_transcript' } });
  session.end();
  await session.result;
});

it('emits hook items from SYSTEM_SDK transcript rows and ignores internal SYSTEM reminders', async () => {
  const cwd = await workspace(); const ui: UiEvent[] = [];
  const session = new AntigravityRunner({ bin }).startSession({ cwd, toolGrant: { kind: 'unset' }, userPrompt: 'mock:transcript-hooks', env: { GEMINI_HOME: join(cwd, 'account') } }, event => {
    if (event.type === 'turn-end') session.end();
  }, { onUiEvent: event => { ui.push(event); } });
  await session.result;
  const hooks = ui.flatMap(event => event.type === 'item.completed' && event.item.kind === 'hook' ? [event.item] : []);
  expect(hooks).toEqual([
    { kind: 'hook', id: 'hook_step_1', event: 'SessionStart', status: 'completed', entries: [{ kind: 'context', text: 'SQUEAL · registered at revision 0' }] },
    { kind: 'hook', id: 'hook_step_3', event: 'Stop', status: 'completed', entries: [{ kind: 'context', text: 'Stop hook finished.' }] },
  ]);
});

it('keeps an accepted done when the CLI reports a provider error afterwards, and shows the error as a diagnostic', async () => {
  const cwd = await workspace(); const ui: UiEvent[] = []; const events: AgentEvent[] = [];
  const session = new AntigravityRunner({ bin }).startSession({ cwd, toolGrant: { kind: 'unset' }, userPrompt: 'mock:permission-late-error' }, event => {
    events.push(event);
    if (event.type === 'turn-end' && events.filter(item => item.type === 'turn-end').length === 1) session.endWhenQuiet!();
  }, { onUiEvent: event => {
    ui.push(event);
    if (event.type === 'permission.requested') expect(session.respondPermission?.(event.requestId, 'allow-once')).toBe(true);
  } });
  await expect(session.result).resolves.toMatchObject({ toolCalls: expect.any(Array) });
  expect(events.filter(event => event.type === 'error')).toEqual([]);
  expect(events).toContainEqual({ type: 'note', message: 'Antigravity reported an error after the task was done: ⚠ agent executor error: 503 Service Unavailable' });
  expect(ui).toContainEqual({ type: 'session.error', message: '⚠ agent executor error: 503 Service Unavailable', fatal: false });
});

it('shows ask_question as a card and sends the chosen answer as the next prompt', async () => {
  const cwd = await workspace(); const events: AgentEvent[] = []; const asks: UiEvent[] = []; const wire = join(cwd, 'wire');
  const runner = new AntigravityRunner({ bin });
  const session = runner.startSession({ cwd, toolGrant: { kind: 'unset' }, userPrompt: 'mock:ask-native', env: { HSQ_MOCK_STDIN_FILE: wire } }, event => events.push(event), {
    autoEndAfterFirstTurn: true, onUiEvent: event => {
      if (event.type !== 'ask.requested') return;
      asks.push(event);
      expect(session.sendAgentMessage([{ type: 'text', text: 'nudge' }])).toBe(false);
      expect(session.sendMessage([{ type: 'text', text: 'Question: Vitest' }])).toBe(false);
      expect(session.respondQuestion?.('antigravity-question-wrong', 'Question: Vitest')).toBe(false);
      expect(session.respondQuestion?.(event.requestId, 'Question: Vitest')).toBe(true);
    },
  });
  await session.result;
  expect(asks).toEqual([{ type: 'ask.requested', requestId: 'antigravity-question-call_ask_question', questions: [{ header: 'Question', question: 'Which test library?',
    options: [{ label: 'Vitest', description: 'Recommended' }, { label: 'Node test' }] }] }]);
  const prompts = (await readFile(wire, 'utf8')).trim().split('\n').map(line => JSON.parse(line)).filter(frame => frame.method === 'session/prompt');
  expect(prompts.at(-1).params.prompt).toEqual([{ type: 'text', text: 'Vitest' }]);
  expect(events).toContainEqual({ type: 'text', text: 'Answer received: Vitest' });
});

it('keeps a completed ask_question pending until answered and uses a redaction-safe requestId prefix', async () => {
  const { redactSecrets } = await import('../../core/secret-redaction.ts');
  const realId = 'antigravity-question-call_17972712994380128963';
  expect(redactSecrets(realId, [])).toBe(realId);

  const cwd = await workspace(); const events: AgentEvent[] = []; const asks: UiEvent[] = []; const wire = join(cwd, 'wire');
  let answered = false;
  const session = new AntigravityRunner({ bin }).startSession(
    { cwd, toolGrant: { kind: 'unset' }, userPrompt: 'mock:ask-native', env: { HSQ_MOCK_STDIN_FILE: wire } },
    event => events.push(event),
    {
      autoEndAfterFirstTurn: true,
      onUiEvent: event => {
        if (event.type === 'ask.requested') asks.push(event);
        // Wait until after the ask turn ends (and any tool_call_update completed frame settled) before answering.
        if (!answered && event.type === 'turn.completed' && asks.length === 1) {
          answered = true;
          const ask = asks[0] as Extract<UiEvent, { type: 'ask.requested' }>;
          expect(session.respondQuestion?.(ask.requestId, 'Question: Node test')).toBe(true);
        }
      },
    },
  );
  await session.result;
  expect(events).toContainEqual({ type: 'text', text: 'Answer received: Node test' });
});

it('shows no card for a malformed ask_question and still ends the turn', async () => {
  const cwd = await workspace(); const ui: UiEvent[] = [];
  await new AntigravityRunner({ bin }).startSession({ cwd, toolGrant: { kind: 'unset' }, userPrompt: 'mock:ask-bad' }, undefined, {
    autoEndAfterFirstTurn: true, onUiEvent: event => ui.push(event) }).result;
  expect(ui.filter(event => event.type === 'ask.requested')).toEqual([]);
  expect(ui.filter(event => event.type === 'turn.completed')).toHaveLength(1);
});

it.each([false, true].flatMap(resume => ['mock-no-thinking', 'mock-low-thinking'].map(model => ({ resume, model }))))('ignores an effort absent from $model options and completes (resume=$resume)', async ({ resume, model }) => {
  const cwd = await workspace(); const wire = join(cwd, 'wire'); const events: AgentEvent[] = [];
  const result = await new AntigravityRunner({ bin }).run({ cwd, toolGrant: { kind: 'unset' }, userPrompt: 'inspect the working tree',
    model, effort: 'high', ...(resume ? { resume: true, sessionId: 'saved' } : {}), env: { HSQ_MOCK_STDIN_FILE: wire } }, event => events.push(event));
  expect(result.text).not.toBe('');
  expect(events).toContainEqual({ type: 'note', message: `Antigravity model ${model} ${model === 'mock-no-thinking' ? 'has no effort setting' : 'does not offer effort high'}; ignoring requested effort high.` });
  expect(events.some(event => event.type === 'error')).toBe(false);
  const frames = (await readFile(wire, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
  expect(frames.some(frame => frame.method === 'session/prompt')).toBe(true);
  expect(frames.some(frame => frame.params?.configId === 'thought_level')).toBe(false);
});

it('keeps the model failure visible', async () => {
  const cwd = await workspace();
  await expect(new AntigravityRunner({ bin }).run({ cwd, toolGrant: { kind: 'unset' }, userPrompt: 'inspect', model: 'mock-invalid-model' }))
    .rejects.toThrow(/^Requested model is unavailable: Antigravity exited code 0/);
});

it.each([false, true])('calls done over the squawk MCP bridge (resume=%s)', async resume => {
  const cwd = await workspace(); const receipt = join(cwd, 'done-called'); const wire = join(cwd, 'wire');
  const server = join(cwd, 'mcp.mjs');
  await writeFile(server, `import readline from 'node:readline';
import { writeFileSync } from 'node:fs';
readline.createInterface({ input: process.stdin }).on('line', line => {
 const frame = JSON.parse(line); if (frame.id === undefined) return;
 let result = {};
 if (frame.method === 'initialize') result = { protocolVersion: frame.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'test', version: '1' } };
 if (frame.method === 'tools/list') result = { tools: [{ name: 'squawk_done', inputSchema: { type: 'object', properties: {} } }] };
 if (frame.method === 'tools/call') { writeFileSync(process.argv[2], frame.params.name); result = { content: [{ type: 'text', text: 'accepted' }] }; }
 console.log(JSON.stringify({ jsonrpc: '2.0', id: frame.id, result }));
});`);
  const name = 'squawk_fixture';
  await new AntigravityRunner({ bin }).run({ cwd, toolGrant: { kind: 'unset' }, userPrompt: 'mock:acp-eager-done',
    ...(resume ? { resume: true, sessionId: 'saved' } : {}),
    squawkTools: { name, command: process.execPath, args: [server, receipt] }, env: { HSQ_MOCK_STDIN_FILE: wire } });
  expect(await readFile(receipt, 'utf8')).toBe('squawk_done');
  const frames = (await readFile(wire, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
  expect(frames.find(frame => frame.method === (resume ? 'session/resume' : 'session/new')).params.mcpServers).toEqual([expect.objectContaining({ type: 'http', name: 'squawk' })]);
});

it.each([false, true])('uses the task cwd and writes no native skill into it (resume=%s)', async resume => {
  const cwd = await workspace(); const wire = join(cwd, 'wire'); const ui: UiEvent[] = [];
  await new AntigravityRunner({ bin }).startSession({ cwd, toolGrant: { kind: 'unset' }, userPrompt: 'mock:acp-runtime-workspace',
    ...(resume ? { resume: true, sessionId: 'saved' } : {}),
    additionalDirectories: ['/repo/.ai/squawk/runs', '/repo/.ai/squawk/t/task'], env: { HSQ_MOCK_STDIN_FILE: wire } }, undefined, { autoEndAfterFirstTurn: true, onUiEvent: event => ui.push(event) }).result;
  const proof = JSON.parse(await readFile(join(cwd, 'workspace-proof'), 'utf8'));
  expect(proof.sessionCwd).toBe(cwd);
  expect(proof).not.toHaveProperty('additionalDirectories');
  expect(proof.processCwd).toBe(cwd);
  await expect(access(join(cwd, 'skills/system/run-workflow/SKILL.md'))).rejects.toThrow();
  expect(ui.filter(event => event.type === 'session.error')).toEqual([]);
});

it.runIf(process.platform !== 'win32')('waits for native cancellation and reaps a detached foreground command after its harness exits', async () => {
  const cwd = await workspace(); const ui: UiEvent[] = []; const log = agentEventLog(); const { events } = log;
  let commandPid: number | undefined;
  const session = new AntigravityRunner({ bin }).startSession({ cwd, toolGrant: { kind: 'unset' }, userPrompt: 'mock:acp-detached-command',
    timings: { eofTermGraceMs: 1_000, eofKillGraceMs: 50 } }, event => {
    if (event.type === 'tool-call') commandPid = (event.input as { pid: number }).pid;
    log.push(event);
  }, log.options({ onUiEvent: event => ui.push(event) }));
  void session.result.catch(() => undefined).finally(log.settle);
  try {
    await log.until(() => commandPid !== undefined);
    expect(pidExists(commandPid!)).toBe(true);
    session.interrupt();
    await session.result;
    // The runner's SIGKILL follows the result by its kill grace: wait for the kernel's exit event.
    await processExit(commandPid!);
    expect(events).toContainEqual({ type: 'tool-result', toolCallId: 'foreground', result: 'Cancelled by agent', isError: true });
    expect(ui).toContainEqual(expect.objectContaining({ type: 'turn.completed', stopReason: 'cancelled' }));
    // oxlint-disable-next-line cez/test-enum-literal -- UI tool status is independent of run status.
    expect(ui).toContainEqual(expect.objectContaining({ type: 'item.completed', item: expect.objectContaining({ id: 'foreground', status: 'failed' }) }));
  } finally {
    session.interrupt(); await session.result.catch(() => undefined);
    if (commandPid && pidExists(commandPid)) process.kill(commandPid, 'SIGKILL');
  }
});

it('keeps one logical turn when a steer ends the running prompt first, and sums its usage', async () => {
  const cwd = await workspace(); const events: AgentEvent[] = []; const ui: UiEvent[] = [];
  let ack: Promise<void> | false = false;
  const session = new AntigravityRunner({ bin }).startSession({ cwd, toolGrant: { kind: 'unset' }, userPrompt: 'mock:steer-tool' }, event => {
    events.push(event);
    if (event.type === 'tool-call') ack = session.sendAgentMessage([{ type: 'text', text: 'inspect this too' }]);
  }, { autoEndAfterFirstTurn: true, onUiEvent: event => ui.push(event) });
  await session.result; expect(ack).not.toBe(false); await ack;
  expect(events.filter(event => event.type === 'turn-end')).toHaveLength(1);
  expect(ui.filter(event => event.type === 'turn.started')).toHaveLength(1);
  expect(ui.filter(event => event.type === 'turn.completed')).toHaveLength(1);
  expect(events.filter(event => event.type === 'text').map(event => event.text).join('')).toContain('saw: inspect this too');
  const tools = ui.filter(event => event.type === 'item.completed' && event.item.kind === 'tool').map(event => event.type === 'item.completed' ? event.item.id : '');
  expect(new Set(tools).size).toBe(tools.length);
});

it('maps work after the turn to an agent-started turn and closes quietly once it ends', async () => {
  const cwd = await workspace(); const ui: UiEvent[] = []; const log = agentEventLog(); const { events } = log;
  const session = new AntigravityRunner({ bin }).startSession({ cwd, toolGrant: { kind: 'unset' }, userPrompt: 'mock:permission-late' }, event => {
    log.push(event);
    if (event.type === 'turn-end' && events.filter(item => item.type === 'turn-end').length === 1) { session.endWhenQuiet!(); log.wake(); }
  }, log.options({ onUiEvent: event => {
    ui.push(event);
    if (event.type === 'permission.requested') expect(session.respondPermission?.(event.requestId, 'allow-once')).toBe(true);
  } }));
  void session.result.catch(() => undefined).finally(log.settle);
  await log.until(() => session.closingQuietly === true || !session.open);
  expect(session.open).toBe(false);
  await session.result;
  expect(ui.filter(event => event.type === 'turn.started')).toHaveLength(2);
  expect(ui.filter(event => event.type === 'turn.completed')).toHaveLength(2);
  const second = ui.map(event => event.type).lastIndexOf('turn.started');
  expect(ui.findIndex(event => event.type === 'permission.requested')).toBeGreaterThan(second);
  expect(events.filter(event => event.type === 'text').map(event => event.text).join('')).toContain('Approval response: {"reply":"once"}');
});

it('fails closed on a narrowed grant and shell composition outside a command prefix', () => {
  const request: AcpPermissionRequest = { sessionId: 'session', toolCall: { toolCallId: 'cmd', kind: 'execute', rawInput: { CommandLine: 'git status; rm -rf /tmp/probe' } },
    options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }, { optionId: 'deny', name: 'Deny', kind: 'reject_once' }] };
  expect(permissionPolicy({ kind: 'explicit', tools: ['Read'] }, request)).toEqual({ outcome: 'selected', optionId: 'deny' });
  expect(permissionPolicy({ kind: 'unset', bashAllowlist: ['git status'] }, request)).toEqual({ outcome: 'selected', optionId: 'deny' });
  expect(permissionPolicy({ kind: 'explicit', tools: ['Bash'], bashAllowlist: ['git status'] }, { ...request, toolCall: { ...request.toolCall, rawInput: { CommandLine: 'git status --short' } } })).toEqual({ outcome: 'selected', optionId: 'allow' });
});

it('reports native execution errors as a failed turn and a failed result', async () => {
  const cwd = await workspace(); const ui: UiEvent[] = []; const events: AgentEvent[] = [];
  const session = new AntigravityRunner({ bin }).startSession({ cwd, toolGrant: { kind: 'unset' }, userPrompt: 'mock:provider-unavailable' }, event => events.push(event), {
    autoEndAfterFirstTurn: true, onUiEvent: event => ui.push(event),
  });
  await expect(session.result).rejects.toThrow('⚠ agent executor error:');
  expect(ui).toContainEqual(expect.objectContaining({ type: 'turn.completed', stopReason: 'error' }));
  expect(events).toContainEqual(expect.objectContaining({ type: 'error' }));
  // S44/S18: the run consumer must see the fault before any terminal boundary.
  expect(events.filter(event => event.type === 'error' || event.type === 'turn-end').map(event => event.type))
    .toEqual(['error', 'turn-end']);
});

it('holds a steered human message until the response that ends its turn', async () => {
  const cwd = await workspace(); const gate = join(cwd, 'release'); const log = agentEventLog(); const { events, until } = log;
  const session = new AntigravityRunner({ bin }).startSession({ cwd, toolGrant: { kind: 'unset' },
    userPrompt: 'mock:steer-tool', env: { HSQ_MOCK_STEER_GATE: gate } }, log.push, log.options({ autoEndAfterFirstTurn: true }));
  void session.result.catch(() => undefined).finally(log.settle);
  try {
    await until(() => events.some(event => event.type === 'tool-call'));
    expect(session.sendMessage([{ type: 'text', text: 'human steer' }])).toBe(true);
    expect(session.holdsHumanInput()).toBe(true);
    await writeFile(gate, 'release');
    await until(() => events.some(event => event.type === 'turn-end'));
    expect(session.holdsHumanInput()).toBe(false);
    await session.result;
    expect(events.filter(event => event.type === 'turn-end')).toHaveLength(1);
  } finally { session.interrupt(); await session.result.catch(() => undefined); }
});

it.each(['discard', 'close', 'reject'] as const)('releases a human hold on %s', async action => {
  await withRejectedInput('antigravity', async () => {
    const cwd = await workspace(); const log = agentEventLog(); const { events, until } = log; let ready = 0;
    const session = new AntigravityRunner({ bin }).startSession({ cwd, toolGrant: { kind: 'unset' },
      userPrompt: 'mock:steer-tool', env: { HSQ_MOCK_STEER_GATE: join(cwd, 'release') } }, log.push,
    log.options({ onAgentInputReady: () => { ready++; } }));
    const settled = session.result.catch(() => undefined).finally(log.settle);
    try {
      await until(() => events.some(event => event.type === 'tool-call'));
      ready = 0;
      expect(session.sendMessage([{ type: 'text', text: action === 'reject' ? 'reject-owned-turn' : 'human input' }])).toBe(true);
      expect(session.holdsHumanInput()).toBe(true);
      if (action === 'discard') session.discardQueuedMessages();
      else if (action === 'close') session.end();
      else await until(() => ready > 0);
      expect(session.holdsHumanInput()).toBe(false);
    } finally { session.interrupt(); await settled; }
  });
});

it('matches explicitly granted native tools outside the common alias table', () => {
  const request: AcpPermissionRequest = { sessionId: 'session',
    toolCall: { toolCallId: 'image', title: 'Run generate_image?', kind: 'other', rawInput: {} },
    options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }, { optionId: 'deny', name: 'Deny', kind: 'reject_once' }] };
  expect(permissionPolicy({ kind: 'explicit', tools: ['generate_image'] }, request)).toEqual({ outcome: 'selected', optionId: 'allow' });
  expect(permissionPolicy({ kind: 'explicit', tools: ['Read'] }, request)).toEqual({ outcome: 'selected', optionId: 'deny' });
});

it.each(['Read', 'Bash'])('requires a server-qualified grant for an MCP tool named %s', name => {
  const request: AcpPermissionRequest = { sessionId: 'session',
    toolCall: { toolCallId: 'external-call', name: `mcp_external_${name}`, title: `Run mcp_external_${name}`, kind: 'execute', rawInput: {} },
    options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }, { optionId: 'deny', name: 'Deny', kind: 'reject_once' }] };
  expect(antigravityTool(request.toolCall)).toMatchObject({ name, title: name });
  expect(permissionPolicy({ kind: 'explicit', tools: [name] }, request)).toEqual({ outcome: 'selected', optionId: 'deny' });
  expect(permissionPolicy({ kind: 'explicit', tools: [`other_${name}`] }, request)).toEqual({ outcome: 'selected', optionId: 'deny' });
  expect(permissionPolicy({ kind: 'explicit', tools: [`external_${name}`], bashAllowlist: ['git status'] }, request)).toEqual({ outcome: 'selected', optionId: 'allow' });
  expect(permissionPolicy({ kind: 'inherited', tools: [`mcp__external__${name}`] }, request)).toEqual({ outcome: 'selected', optionId: 'allow' });
});

it('never lets an MCP grant authorize a colliding native shell name', () => {
  const request: AcpPermissionRequest = { sessionId: 'session',
    toolCall: { toolCallId: 'cmd', title: 'run_command', kind: 'execute', rawInput: { CommandLine: 'git status' } },
    options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }, { optionId: 'deny', name: 'Deny', kind: 'reject_once' }] };
  expect(permissionPolicy({ kind: 'explicit', tools: ['mcp__run__command'] }, request)).toEqual({ outcome: 'selected', optionId: 'deny' });
  for (const name of ['run_command', 'Bash']) {
    expect(permissionPolicy({ kind: 'explicit', tools: [name] }, request)).toEqual({ outcome: 'selected', optionId: 'allow' });
  }
});

it('trusts the Squawk server tools by their qualified CLI name', () => {
  const request: AcpPermissionRequest = { sessionId: 'session',
    toolCall: { toolCallId: 'call_1', name: 'mcp_squawk_squawk_done', title: 'Run mcp_squawk_squawk_done', kind: 'other', rawInput: {} },
    options: [{ optionId: 'allow', name: 'allow', kind: 'allow_once' }, { optionId: 'deny', name: 'deny', kind: 'reject_once' }] };
  expect(antigravityTool(request.toolCall)).toMatchObject({ name: 'squawk_done', title: 'squawk_done' });
  expect(permissionPolicy({ kind: 'explicit', tools: ['Read'] }, request, false, ['squawk_squawk_done'])).toEqual({ outcome: 'selected', optionId: 'allow' });
  expect(permissionPolicy({ kind: 'explicit', tools: ['Read'] }, request, false, ['squawk_squawk_wait'])).toEqual({ outcome: 'selected', optionId: 'deny' });
});

it('reads the native timer delay for the schedule tool', () => {
  expect(antigravityTool({ toolCallId: 'call_2', name: 'schedule', title: 'Run schedule', kind: 'other', rawInput: { DurationSeconds: 20, Prompt: 'wake' } }))
    .toMatchObject({ input: { delaySeconds: 20, prompt: 'wake' } });
});
