import '../ci-wait/tools.testkit.ts';
import '../built-in-wait-kinds.testkit.ts';
import { BUILT_IN_RUNNER_IDS } from './built-in-runner-ids.testkit.ts';
import { WAIT_KIND, WAIT_PHASE, WAIT_SOURCE, WAIT_VIA } from '@open-mercato/cezar-contract/wait-factories.testkit';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { ToolGrant } from './agent-runner.ts';
import { driveSeam, seedMockSession } from './harness-parity-core.testkit.ts';
import { runnerDefinition } from './runner-registry.ts';
import { sessionWire } from '../workflows/runner-session-wires.testkit.ts';
import type { WireRow } from '../workflows/native-session-wire.testkit.ts';
import { buildChildEnv } from './agent-env.ts';
import { buildClaudeArgs } from '../runners/claude/claude-cli-runner.ts';
import { buildPiArgs } from '../runners/pi/pi-runner.ts';
import { ciOpenCodeEnv } from '../runners/opencode/opencode-runtime-config.ts';
import { allowedToolsForStep } from '../workflows/types.ts';
import { askAnswerHint, askToolDefinition, cancelWaitToolDefinition, squawkServerInstructions, waitToolDefinition } from '../ci-wait/tools.ts';
import { UNSET_TOOL_GRANT } from './tool-grant.testkit.ts';

const descriptor = { name: 'squawk_test', command: process.execPath, args: ['/installed/dist/ci-wait/mcp.js'] };
const spec = { cwd: '/tmp', userPrompt: 'task', squawkTools: descriptor };

export function registerCiDefinitionsAndInjection() {
// hearsay-tools/cezarion#1233: one wait tool and one cancel tool reach every runner through
// the shared list.
describe('wait tool definitions', () => {
  it('advertises squawk_wait as one flat object schema', () => {
    const schema = waitToolDefinition.inputSchema;
    expect(schema.type).toBe('object');
    // The Anthropic tool API refuses a top-level union; the kinds validate on the server.
    for (const key of ['oneOf', 'anyOf', 'allOf']) expect(schema).not.toHaveProperty(key);
    // hearsay-tools/cezarion#1425: kind "pr" replaced kind "ci" and takes a target and a conflict switch.
    // hearsay-tools/squawk#4808: kind "task" moved to task_wait; squawk_wait keeps pr, request, timer, process.
    expect(schema.properties).toMatchObject({ kind: { enum: ['pr', 'request', 'timer', 'process'] }, until: { enum: ['checks', 'merge'], default: 'checks' }, wake_on_conflict: { type: 'boolean', default: true }, checks: { enum: ['required', 'all'], default: 'required' }, watch: { type: 'object', required: ['wake_on'] } });
    expect(Object.keys(schema.properties ?? {}).sort()).toEqual(['checks', 'close_session', 'exit_file', 'head_sha', 'kind', 'mode', 'note', 'operation_id', 'pid', 'pr', 'request_ids', 'seconds', 'timeout_seconds', 'until', 'wake_on_conflict', 'watch']);
    expect((schema.properties as Record<string, { description: string }>).wake_on_conflict!.description).toContain('your work depends on another PR merging');
    expect((schema.properties as Record<string, { description: string }>).until!.description).toContain('"merge"');
    expect(waitToolDefinition.description).toContain('kind "pr"');
    expect(waitToolDefinition.description).toContain('To wait for the user, call squawk_ask.');
    expect(schema).toMatchObject({ required: ['kind'], additionalProperties: false });
    expect(schema.properties).toMatchObject({ seconds: { minimum: 60, maximum: 604800 }, timeout_seconds: { minimum: 1, maximum: 7200, default: 1800 }, note: { maxLength: 512 } });
    expect(JSON.stringify(schema)).not.toMatch(/"(?:oneOf|anyOf|allOf)"/);
    expect(cancelWaitToolDefinition.inputSchema).toMatchObject({ type: 'object', required: ['wait_id'], additionalProperties: false });
    expect(Object.keys(cancelWaitToolDefinition.inputSchema.properties ?? {})).toEqual(['wait_id']);
  });

  // hearsay-tools/cezarion#1234: the user's answer has its own tool, and its card is required.
  it('advertises squawk_ask with a required card, whose questions take options only when they offer choices', () => {
    const schema = askToolDefinition.inputSchema;
    expect(schema).toMatchObject({ type: 'object', required: ['context', 'questions'], additionalProperties: false });
    expect(Object.keys(schema.properties ?? {})).toEqual(['context', 'questions', 'attachments']);
    expect(schema.properties).toMatchObject({ context: { type: 'string', minLength: 1, maxLength: 20000 } });
    expect(schema.properties).toMatchObject({ questions: { type: 'array', minItems: 1, maxItems: 4, items: { required: ['header', 'question'], properties: { header: { maxLength: 12 }, options: { minItems: 2, maxItems: 4 } } } } });
    expect(JSON.stringify(schema)).not.toMatch(/"(?:oneOf|anyOf|allOf)"/);
    expect(askToolDefinition.description).toContain('leave the options out to let the user type the answer');
    // hearsay-tools/cezarion#1458: the content goes in context, the tested text (research 77dfb5c4).
    expect(askToolDefinition.description).toMatch(new RegExp(String.raw`^Ask the user for a decision or missing input\. Put the full draft, findings, evidence and option meanings needed for the decision in context\. Squawk renders context as Markdown above the question card\. The user cannot see your reasoning or rejected tool calls\. The question is a short choice, not the place for supporting detail\. `));
    expect(askToolDefinition.description).toMatch(/Then end your turn; the answers wake you\.$/);
    // hearsay-tools/squawk#5226: several questions may be open; the agent wakes once, when all are answered or cleared.
    expect(askToolDefinition.description).toContain('Several questions may be open at once, up to the open card limit; you wake once, when every open question is answered or cleared, with all answers together.');
    expect(askToolDefinition.description).toContain('pass its card_id to squawk_cancel_wait');
    expect(askToolDefinition.description).not.toContain('assistant text');
    expect(askToolDefinition.description).toContain('a header of at most 12 characters, a short question of at most 400 characters');
    expect(squawkServerInstructions()).toContain('- squawk_ask: load for a user decision or missing input; provide the full draft or findings in its rendered context field.');
  });

  // hearsay-tools/cezarion#1428: a rejected card's arguments never reach the user, so the retry
  // hint says where the detail that no longer fits goes.
  it('tells a rejected squawk_ask to put the detail it cuts in context before it retries', () => {
    expect(askAnswerHint({ ok: false, code: 'invalid_request', message: 'too long' })).toBe('Not asked. The user never sees a rejected call. Fix the call from the message: put the detail in context and keep each question short.');
    expect(askAnswerHint({ ok: false, code: 'autonomous_run', message: 'continue', open_waits: [] })).toBe('Not asked. Fix the call from the message, or continue without asking.');
    expect(askAnswerHint({ ok: true, wait_id: 'w', card_id: 'c', open_waits: [] })).toBe(`Asked. Squawk shows the context and question card to the user. End your turn; you wake once every open question is answered or cleared.`);
  });
});

describe('CI tool injection', () => {
  it('never inherits another session authority, including full-env mode', () => {
    for (const backend of BUILT_IN_RUNNER_IDS) for (const full of ['0', '1']) {
      const source = { HSQ_TOOL_TOKEN: 'parent', HSQ_TOOL_SOCKET: 'parent.sock', HSQ_AGENT_ENV_FULL: full };
      const clean = buildChildEnv({ backend, source });
      expect(clean.HSQ_TOOL_TOKEN).toBeUndefined();
      expect(clean.HSQ_TOOL_SOCKET).toBeUndefined();
      expect(buildChildEnv({ backend, source, extraEnv: { HSQ_TOOL_TOKEN: 'child' } }).HSQ_TOOL_TOKEN).toBe('child');
    }
  });
  it('Claude admits only the generated tool and preserves user settings', () => {
    const args = buildClaudeArgs({ ...spec, toolGrant: { kind: 'explicit', tools: ['Read'] } });
    expect(JSON.parse(args[args.indexOf('--mcp-config') + 1]!)).toEqual({ mcpServers: { [descriptor.name]: { command: descriptor.command, args: descriptor.args, env: { HSQ_TOOL_TOKEN: '${HSQ_TOOL_TOKEN}', HSQ_TOOL_SOCKET: '${HSQ_TOOL_SOCKET}', HSQ_AUTOMATIONS: '${HSQ_AUTOMATIONS}' } } } });
    expect(args[args.indexOf('--allowedTools') + 1]).toBe('Read,mcp__squawk_test__squawk_wait,mcp__squawk_test__squawk_ask,mcp__squawk_test__squawk_cancel_wait,mcp__squawk_test__squawk_done,mcp__squawk_test__squawk_action,mcp__squawk_test__squawk_report,mcp__squawk_test__squawk_history_search,mcp__squawk_test__squawk_history_read,mcp__squawk_test__squawk_schedule_task,mcp__squawk_test__squawk_automation,mcp__squawk_test__squawk_scheduled_tasks');
    expect(args).not.toContain('--strict-mcp-config');
  });
  it('Pi preserves discovered extensions, retry, runaway-reply and project-skills extensions and selected tools', () => {
    const args = buildPiArgs({ ...spec, toolGrant: { kind: 'explicit', tools: ['Read'] } });
    expect(args.filter(value => value === '--extension')).toHaveLength(4);
    expect(args).not.toContain('--no-extensions');
    expect(args[args.indexOf('--tools') + 1]).toBe('read,squawk_wait,squawk_ask,squawk_cancel_wait,squawk_done,squawk_action,squawk_report,squawk_history_search,squawk_history_read,squawk_schedule_task,squawk_automation,squawk_scheduled_tasks');
  });
  it('Pi keeps the CI extension tools active on the default list by sending no allowlist (hearsay-tools/cezarion#1305)', () => {
    const args = buildPiArgs({ ...spec, toolGrant: { kind: 'step-default', tools: allowedToolsForStep(undefined, 'pi') } });
    expect(args.filter(value => value === '--extension')).toHaveLength(5);
    expect(args).not.toContain('--no-extensions');
    expect(args).not.toContain('--tools');
    expect(args).toContain('--no-builtin-tools');
    // pi activates an extension's tools on registration; naming them again is not needed.
    expect(args[args.indexOf('--cezar-builtin-tools') + 1]!.split(',').filter(name => name.startsWith('squawk_'))).toEqual([]);
  });
  it('Pi admits only the Squawk tools when an empty list carries them (hearsay-tools/cezarion#1305)', () => {
    const args = buildPiArgs({ ...spec, toolGrant: { kind: 'explicit', tools: [] } });
    expect(args).not.toContain('--no-tools');
    expect(args[args.indexOf('--tools') + 1]).toBe('squawk_wait,squawk_ask,squawk_cancel_wait,squawk_done,squawk_action,squawk_report,squawk_history_search,squawk_history_read,squawk_schedule_task,squawk_automation,squawk_scheduled_tasks');
  });
  it('OpenCode merges runtime config without overwriting servers or permissions', () => {
    const supplied = { mcp: { existing: { type: 'remote', url: 'https://example.org/mcp' } }, permission: { '*': 'deny' } };
    const env = ciOpenCodeEnv({ toolGrant: UNSET_TOOL_GRANT, ...spec, env: { OPENCODE_CONFIG_CONTENT: JSON.stringify(supplied) } });
    const merged = JSON.parse(env!.OPENCODE_CONFIG_CONTENT!);
    expect(merged.permission).toEqual(supplied.permission);
    expect(merged.mcp.existing).toEqual(supplied.mcp.existing);
    expect(merged.mcp[descriptor.name]).toEqual({ type: 'local', command: [descriptor.command, ...descriptor.args], enabled: true });
    expect(() => ciOpenCodeEnv({ toolGrant: UNSET_TOOL_GRANT, ...spec, env: { OPENCODE_CONFIG_CONTENT: '{broken' } })).toThrow(/configuration/i);
  });
  it('preserves valid OpenCode JSONC runtime settings with comments and trailing commas', () => {
    const env = ciOpenCodeEnv({ toolGrant: UNSET_TOOL_GRANT, ...spec, env: { OPENCODE_CONFIG_CONTENT: `{
      // Existing team policy
      "permission": {"*": "deny",},
      "mcp": {"existing": {"type": "remote", "url": "https://example.org/mcp",},},
    }` } });
    const merged = JSON.parse(env!.OPENCODE_CONFIG_CONTENT!);
    expect(merged.permission).toEqual({ '*': 'deny' });
    expect(merged.mcp.existing).toEqual({ type: 'remote', url: 'https://example.org/mcp' });
    expect(merged.mcp[descriptor.name].command).toEqual([descriptor.command, ...descriptor.args]);
  });
  for (const backend of BUILT_IN_RUNNER_IDS) for (const resume of [false, true]) {
    it(`${backend} exposes CI on ${resume ? 'resume' : 'fresh'} wire with delegation controls preserved`, async () => {
      const dir = mkdtempSync(join(tmpdir(), 'cez-ci-wire-'));
      try {
        const file = join(dir, 'wire');
        if (resume) seedMockSession(backend, file);
        const obs = await driveSeam(backend, 'baseline', { spec: { squawkTools: descriptor, resume, restrictCrossSessionMessaging: true, env: { HSQ_MOCK_ARGS_FILE: file } } });
        expect(obs.v1.filter(event => event.type === 'error')).toEqual([]);
        const rows = readFileSync(file, 'utf8').trim().split('\n').map(line => JSON.parse(line) as WireRow);
        sessionWire(backend).expectCiWire(rows, { descriptor, resume, governed: true, backend });
      } finally { rmSync(dir, { recursive: true, force: true }); }
    }, 20_000);
  }
});

}

export function registerCiValidation() {
// H1: every offline wire must actually discover AND call the shipped adapter,
// including resumed sessions. A recorded descriptor alone is insufficient.
describe('CI H1 executable harness parity', () => {
  for (const backend of BUILT_IN_RUNNER_IDS) for (const resume of [false, true]) for (const valid of [true, false]) {
    it(`${backend} ${valid ? 'registers valid' : 'rejects invalid'} CI calls on ${resume ? 'resume' : 'fresh'}`, async () => {
      const { CiToolController } = await import('../ci-wait/controller.ts');
      const controller = await CiToolController.start();
      const dir = mkdtempSync(join(tmpdir(), 'cez-ci-call-'));
      let registrations = 0;
      const wait = { id: '11111111-1111-4111-8111-111111111111', generation: 'gen', turnId: 'turn', timeoutSeconds: 1800, until: 'checks' as const, wakeOnConflict: true, prUrl: 'https://github.com/owner/repo/pull/1', repository: 'owner/repo', prNumber: 1, headSha: 'a'.repeat(40), registeredAt: '2026-09-22T00:00:00.000Z', deadline: '2026-09-22T00:30:00.000Z', phase: 'registered' as const };
      const session = controller.provision({
        registerWait: async () => { registrations++; return { answer: { ok: true, wait_id: wait.id, kind: WAIT_KIND.pr, deadline: wait.deadline, open_waits: [] }, wait: { ...wait, kind: WAIT_KIND.pr, source: WAIT_SOURCE.agent, via: WAIT_VIA.squawk_wait, phase: WAIT_PHASE.open } }; },
        cancelWait: async () => ({ cancelled: false, code: 'not_found', message: 'none' }),
        ask: async () => { throw new Error('not an ask test'); },
        finishTurn: async () => ({ ok: true, finishes: 'at_turn_end', completes: 'task', open_waits: [] }),
      });
      try {
        const resultFile = join(dir, 'result');
        const file = join(dir, 'wire');
        if (resume) seedMockSession(backend, file);
        const obs = await driveSeam(backend, 'baseline', { spec: { squawkTools: session.descriptor, resume, userPrompt: `mock:ci-wait ${valid ? wait.prUrl : 'https://github.com/owner/repo/issues/1'}`, env: { ...session.env, HSQ_MOCK_ARGS_FILE: file, HSQ_MOCK_CI_RESULT: resultFile } } });
        expect(obs.v1.filter(event => event.type === 'error')).toEqual([]);
        expect(registrations).toBe(valid ? 1 : 0);
        const result = JSON.parse(readFileSync(resultFile, 'utf8'));
        expect(result.names).toEqual(['squawk_wait', 'squawk_ask', 'squawk_cancel_wait', 'squawk_done', 'squawk_action', 'squawk_report', 'squawk_history_search', 'squawk_history_read', 'squawk_schedule_task', 'squawk_automation', 'squawk_scheduled_tasks']);
        if (valid) {
          expect(result.response.isError).not.toBe(true);
          expect(JSON.stringify(result.response)).toContain(wait.id);
        } else {
          expect(result.response.isError).toBe(true);
          expect(JSON.stringify(result.response)).toContain('invalid_request');
        }
        expect(JSON.stringify(result)).not.toContain(session.env.HSQ_TOOL_TOKEN);
        expect(readFileSync(join(dir, 'wire'), 'utf8')).not.toContain(session.env.HSQ_TOOL_TOKEN);
        expect(readFileSync(join(dir, 'wire'), 'utf8')).not.toContain(session.env.HSQ_TOOL_SOCKET);
      } finally { await controller.close(); rmSync(dir, { recursive: true, force: true }); }
    }, 20000);
  }
});

}

export const CI_NATIVE_GROUPS = {
  waitCancel: ['squawk_wait', 'squawk_cancel_wait'],
  askDone: ['squawk_ask', 'squawk_done'],
  report: ['squawk_report'],
} as const;

/** Built-in runners whose default tool list bypasses the CLI allowlist (hearsay-tools/cezarion#1305). */
export function bypassAllowlistRunners(runners: readonly string[] = BUILT_IN_RUNNER_IDS): string[] {
  return runners.filter(backend => runnerDefinition(backend).mock.defaultToolsBypassAllowlist);
}

export function registerCiNativeTools(tools: readonly string[]) {
// U0 (hearsay-tools/cezarion#1233): `squawk_wait` and `squawk_cancel_wait` are admitted on each
// runner's own tool list and reach this session's handlers through its native wire, fresh and
// resumed, through the real bundled adapter (or the Pi extension).
describe('U0 wait tools on every native wire', () => {
  const wait = { id: '11111111-1111-4111-8111-111111111111', kind: WAIT_KIND.pr, source: WAIT_SOURCE.agent, via: WAIT_VIA.squawk_wait, generation: 'gen', turnId: 'turn', timeoutSeconds: 1800, until: 'checks' as const, wakeOnConflict: true, prUrl: 'https://github.com/owner/repo/pull/1', repository: 'owner/repo', prNumber: 1, headSha: 'a'.repeat(40), registeredAt: '2026-09-22T00:00:00.000Z', deadline: '2026-09-22T00:30:00.000Z', phase: WAIT_PHASE.open };
  const openWaits = [{ wait_id: wait.id, kind: WAIT_KIND.pr, deadline: wait.deadline, summary: 'CI for owner/repo#1' }];
  const call = (name: string, args: unknown) => `mock:cezar-tool ${name} ${Buffer.from(JSON.stringify(args)).toString('base64url')}`;
  const context = '## Findings\n\n- the parser drops comments';
  const questions = [{ header: 'Area', question: 'Which area should I start with?', multiSelect: false, options: [{ label: 'Parser' }, { label: 'Lexer' }] }];
  const humanId = '22222222-2222-4222-8222-222222222222';
  // hearsay-tools/squawk#5226: squawk_ask answers the question card and its barrier wait.
  const cardId = '33333333-3333-4333-8333-333333333333';
  const humanOpen = [{ wait_id: humanId, kind: WAIT_KIND.card, summary: 'blocking card barrier (1 open)' }];
  const cases = [
    { tool: 'squawk_wait', args: { kind: WAIT_KIND.pr, pr: wait.prUrl }, resume: false },
    { tool: 'squawk_wait', args: { kind: WAIT_KIND.pr, pr: wait.prUrl }, resume: true },
    { tool: 'squawk_cancel_wait', args: { wait_id: wait.id }, resume: false },
    // hearsay-tools/cezarion#1234: the user is asked through squawk_ask, with its card.
    { tool: 'squawk_ask', args: { context, questions }, resume: false },
    { tool: 'squawk_ask', args: { context, questions }, resume: true },
    // hearsay-tools/cezarion#1234: squawk_done reaches the session's finishTurn.
    { tool: 'squawk_done', args: {}, resume: false },
    { tool: 'squawk_done', args: {}, resume: true },
    // hearsay-tools/squawk#5690: squawk_report reaches the session's report handler.
    { tool: 'squawk_report', args: { headline: 'The plan is settled' }, resume: false },
    { tool: 'squawk_report', args: { headline: 'The plan is settled' }, resume: true },
  ];
  // hearsay-tools/cezarion#1305: runners whose step-default bypasses the CLI allowlist admit
  // Squawk tools by name on a narrowed list, through no allowlist on the default list, and as the
  // only names on an empty one.
  const bypassDrives = bypassAllowlistRunners()
    .flatMap(backend => [
      { label: 'the default tool list', toolGrant: { kind: 'step-default', tools: allowedToolsForStep(undefined, backend) } as ToolGrant },
      { label: 'an empty tool list', toolGrant: { kind: 'explicit', tools: [] } as ToolGrant },
    ].flatMap(list => [false, true].map(resume => ({ backend, ...cases[0]!, resume, ...list, label: ` with ${list.label}` }))));
  const drives = [
    ...BUILT_IN_RUNNER_IDS.flatMap(backend => cases.map(entry => ({ backend, ...entry, label: '', toolGrant: { kind: 'explicit', tools: ['Read'] } as ToolGrant }))),
    ...bypassDrives,
  ];
  for (const { backend, tool, args, resume, label, toolGrant } of drives.filter(entry => tools.includes(entry.tool))) {
    it(`${backend} U0 calls ${tool} through its native wire on ${resume ? 'resume' : 'fresh'}${label}`, async () => {
      const { CiToolController } = await import('../ci-wait/controller.ts');
      const controller = await CiToolController.start();
      const dir = mkdtempSync(join(tmpdir(), 'cez-wait-call-'));
      const calls: unknown[][] = [];
      const session = controller.provision({
        registerWait: async (request, via) => {
          calls.push(['wait', request, via]);
          return { answer: { ok: true, wait_id: wait.id, kind: WAIT_KIND.pr, deadline: wait.deadline, open_waits: openWaits }, wait };
        },
        ask: async request => { calls.push(['ask', request]); return { ok: true, wait_id: humanId, card_id: cardId, open_waits: humanOpen }; },
        cancelWait: async request => { calls.push(['cancel', request]); return { cancelled: true, wait_id: wait.id, open_waits: [] }; },
        finishTurn: async request => { calls.push(['done', request]); return { ok: true, finishes: 'at_turn_end', completes: 'task', open_waits: openWaits }; },
        report: async request => { calls.push(['report', request]); return { ok: true, unchanged: true }; },
      });
      try {
        const resultFile = join(dir, 'result');
        const file = join(dir, 'wire');
        if (resume) seedMockSession(backend, file);
        const obs = await driveSeam(backend, 'baseline', { spec: { squawkTools: session.descriptor, resume, toolGrant, restrictCrossSessionMessaging: true, userPrompt: call(tool, args), env: { ...session.env, HSQ_MOCK_ARGS_FILE: file, HSQ_MOCK_CI_RESULT: resultFile } } });
        expect(obs.v1.filter(event => event.type === 'error')).toEqual([]);
        const result = JSON.parse(readFileSync(resultFile, 'utf8'));
        expect(result.names).toEqual(['squawk_wait', 'squawk_ask', 'squawk_cancel_wait', 'squawk_done', 'squawk_action', 'squawk_report', 'squawk_history_search', 'squawk_history_read', 'squawk_schedule_task', 'squawk_automation', 'squawk_scheduled_tasks']);
        expect(result.response.isError).not.toBe(true);
        const [json, hint] = result.response.content[0].text.split('\n');
        if (tool === 'squawk_ask') {
          expect(calls).toEqual([['ask', { context, questions }]]);
          expect(JSON.parse(json)).toEqual({ ok: true, wait_id: humanId, card_id: cardId, open_waits: humanOpen });
          expect(hint).toBe(`Asked. Squawk shows the context and question card to the user. End your turn; you wake once every open question is answered or cleared.`);
        } else if (tool === 'squawk_wait') {
          expect(calls).toEqual([['wait', { ...args, operation_id: expect.any(String), timeout_seconds: 1800, until: 'checks', wake_on_conflict: true, checks: 'required' }, 'squawk_wait']]);
          expect(JSON.parse(json)).toEqual({ ok: true, wait_id: wait.id, kind: WAIT_KIND.pr, deadline: wait.deadline, open_waits: openWaits });
          expect(hint).toBe('Registered. End your turn to wait; any open wait wakes you when it resolves.');
        } else if (tool === 'squawk_done') {
          expect(calls).toEqual([['done', {}]]);
          expect(JSON.parse(json)).toEqual({ ok: true, finishes: 'at_turn_end', completes: 'task', open_waits: openWaits });
          expect(hint).toBe(`Accepted. End your turn; Squawk finishes the task at its end.`);
        } else if (tool === 'squawk_report') {
          expect(calls).toEqual([['report', args]]);
          expect(JSON.parse(json)).toEqual({ ok: true, unchanged: true });
          expect(hint).toBe('The stored report already says this. Continue your work.');
        } else {
          expect(calls).toEqual([['cancel', args]]);
          expect(JSON.parse(json)).toEqual({ cancelled: true, wait_id: wait.id, open_waits: [] });
        }
        // Each allow-listing wire names both tools; the others admit the whole server.
        const rows = readFileSync(file, 'utf8').trim().split('\n').map(line => JSON.parse(line) as WireRow);
        sessionWire(backend).expectSquawkToolAdmission(rows, {
          serverName: session.descriptor.name,
          expectedTools: ['squawk_wait', 'squawk_ask', 'squawk_cancel_wait', 'squawk_done', 'squawk_action', 'squawk_report', 'squawk_history_search', 'squawk_history_read'],
        });
        expect(readFileSync(file, 'utf8')).not.toContain(session.env.HSQ_TOOL_TOKEN);
      } finally { await controller.close(); rmSync(dir, { recursive: true, force: true }); }
    }, 20000);
  }
});
}
